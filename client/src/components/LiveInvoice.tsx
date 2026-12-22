import { Check, FilePlus2, Flashlight, ScanLine, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { messageOf, refreshAll } from "../api";
import { at, chain, type Plane } from "../live/plane";
import { LiveReader, type LiveState, type Page } from "../live/reader";
import { saveScan } from "../live/save";
import { around, type Rect } from "../ocr/locate";
import type { Region } from "../ocr/image";
import { formatDay } from "../rules/dates";
import { explain } from "./CameraButton";
import { fly } from "./lift";
import { calm } from "./Viewer";
import { show } from "./ui";

/** Browsers only offer the live camera on https or localhost. */
export const canScanLive = () => typeof navigator.mediaDevices?.getUserMedia === "function";

const ROWS = ["supplier", "number", "date", "lines"] as const;
type RowKey = (typeof ROWS)[number];
const LABEL: Record<RowKey, string> = { supplier: "Supplier", number: "Invoice no.", date: "Date", lines: "Products" };
/** Product pieces that fly at once; a long invoice shows its count instead. */
const MOST_PIECES = 5;

export function LiveInvoice({ onClose, onSaved }: { onClose: () => void; onSaved: (id: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [reader, setReader] = useState<LiveReader | null>(null);
  const [track, setTrack] = useState<MediaStreamTrack | null>(null);
  const [light, setLight] = useState(false);
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
    const screen = navigator.wakeLock?.request("screen").catch(() => null);
    let stream: MediaStream | null = null;
    let live: LiveReader | null = null;
    let closed = false;
    const awake = () => !document.hidden && void video.current?.play().catch(() => undefined);
    document.addEventListener("visibilitychange", awake);
    navigator.mediaDevices
      .getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } } })
      .then((s) => {
        stream = s;
        if (closed) return s.getTracks().forEach((t) => t.stop());
        const camera = s.getVideoTracks()[0] ?? null;
        void camera?.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => undefined);
        camera?.addEventListener("ended", () => setProblem("The camera stopped. Close this and open it again."));
        setTrack(camera);
        video.current!.srcObject = s;
        live = new LiveReader(video.current!);
        live.start();
        setReader(live);
      })
      .catch((error: DOMException) => {
        if (!closed) setProblem(explain(error.name));
      });
    return () => {
      closed = true;
      live?.close();
      stream?.getTracks().forEach((t) => t.stop());
      document.removeEventListener("visibilitychange", awake);
      void screen?.then((lock) => lock?.release());
    };
  }, []);

  const finish = async () => {
    if (!reader || saving) return;
    setSaving(true);
    setProblem("");
    try {
      const id = await saveScan(reader);
      await refreshAll();
      onSaved(id);
    } catch (error) {
      setProblem(messageOf(error));
      setSaving(false);
    }
  };

  // Not in the standard types yet; phones with a light report it.
  const hasLight = Boolean((track?.getCapabilities?.() as { torch?: boolean } | undefined)?.torch);
  return (
    <dialog ref={dialog} className="live" aria-label="Scan invoice" onClose={onClose}>
      <div className="live-view">
        <video ref={video} autoPlay playsInline muted />
        {reader && <Overlay reader={reader} video={video} />}
        <div className="live-bar">
          <h2>Scan invoice</h2>
          {hasLight && (
            <button
              type="button"
              className="live-tool"
              aria-pressed={light}
              onClick={() => void track!.applyConstraints({ advanced: [{ torch: !light } as MediaTrackConstraintSet] }).then(() => setLight(!light), () => undefined)}
            >
              <Flashlight aria-hidden /> Light
            </button>
          )}
          <button type="button" className="live-tool" onClick={() => dialog.current?.close()}>
            <X aria-hidden /> Close
          </button>
        </div>
      </div>
      <div className="live-tray">
        {problem && (
          <p className="form-error" role="alert">
            {problem}
          </p>
        )}
        {reader && <Tray reader={reader} dialog={dialog} video={video} saving={saving} onFinish={() => void finish()} />}
      </div>
    </dialog>
  );
}

const useLive = (reader: LiveReader) => useSyncExternalStore(reader.subscribe, reader.snapshot);

function Tray({ reader, dialog, video, saving, onFinish }: { reader: LiveReader; dialog: React.RefObject<HTMLDialogElement | null>; video: React.RefObject<HTMLVideoElement | null>; saving: boolean; onFinish: () => void }) {
  const state = useLive(reader);
  const list = useRef<HTMLUListElement>(null);
  const values = useMemo(() => valuesIn(state), [state]);
  /** What each row shows: a value appears once its piece of paper has landed. */
  const [landed, setLanded] = useState<Partial<Record<RowKey, string>>>({});
  const flown = useRef(new Set<string>());
  const flying = useRef(new Set<RowKey>());
  const latest = useRef(values);
  latest.current = values;

  useEffect(() => {
    const { page } = state;
    for (const key of ROWS) {
      const value = values[key];
      if (landed[key] === value) continue;
      if (flying.current.has(key)) continue;
      const land = () => setLanded((all) => ({ ...all, [key]: latest.current[key] }));
      const row = list.current?.querySelector<HTMLElement>(`[data-row="${key}"]`);
      const once = `${page?.number}-${key}`;
      const pieces = page && value && row && !flown.current.has(once) && !calm() ? piecesOf(page, key) : [];
      if (value) flown.current.add(once);
      if (pieces.length === 0) {
        land();
        continue;
      }
      flying.current.add(key);
      void Promise.all(
        pieces.map(async (rect, i) => {
          await new Promise((r) => setTimeout(r, i * 130));
          const from = onScreen(reader.viewAt(performance.now()), page!, rect, video.current);
          if (from && dialog.current?.open) await fly(from, { url: cut(page!, rect), width: from.width, height: from.height, x: 0, y: 0 }, row!, dialog.current);
        }),
      ).then(() => {
        flying.current.delete(key);
        land();
      });
    }
    // `landed` only stops a value from landing twice.
  }, [values]);

  const done = state.tone === "done";
  useEffect(() => {
    if (!done) return;
    beep();
    navigator.vibrate?.(60);
  }, [done]);

  const next = state.pagesBefore + 1;
  return (
    <>
      <p className={`live-hint is-${state.tone}`} role="status">
        {done ? <Check aria-hidden /> : <span className="live-lamp" aria-hidden />}
        <span>{state.hint}</span>
      </p>
      <ul ref={list} aria-label="Details found">
        {ROWS.map((key) => {
          const value = landed[key];
          const sure = state.sure.has(key);
          return (
            <li key={key} data-row={key} className={value ? "is-in" : ""}>
              <span className="scan-label">{LABEL[key]}</span>
              <span className={`scan-value ${key === "number" ? "code" : ""}`}>{value ?? ""}</span>
              {value && (sure ? <Check aria-label="Read twice, the same both times" /> : <small>{done ? "check it" : "checking"}</small>)}
            </li>
          );
        })}
      </ul>
      <div className="live-end">
        <button type="button" className={`button ${state.complete || done ? "button-main" : ""}`} disabled={saving} onClick={onFinish}>
          {saving ? "Saving…" : state.complete ? "Done, open the form" : "Read it as a photo instead"}
        </button>
        {state.complete && (
          <button type="button" className="button" disabled={saving} onClick={() => reader.nextPage()}>
            <FilePlus2 aria-hidden /> Page {next + 1}
          </button>
        )}
        {done && state.missing.size > 0 && (
          <button type="button" className="link" disabled={saving} onClick={() => reader.tryAgain()}>
            Scan again for what's missing
          </button>
        )}
      </div>
    </>
  );
}

function valuesIn({ found }: LiveState): Partial<Record<RowKey, string>> {
  if (!found) return {};
  const units = found.lines.reduce((t, l) => t + (l.orderedQty ?? 0), 0);
  const [only] = found.lines;
  const count = found.lines.length === 1 && only ? only.productCode || only.description : `${found.lines.length} lines`;
  return {
    ...(found.supplier && { supplier: found.supplier }),
    ...(found.invoiceNumber && { number: found.invoiceNumber }),
    ...(found.invoiceDate && { date: formatDay(found.invoiceDate) }),
    ...(found.lines.length > 0 && { lines: `${count}${units > 0 ? `, ${show(units)} ${units === 1 ? "unit" : "units"}` : ""}` }),
  };
}

/** The places a row's value was read from, as fractions of the page. */
function piecesOf(page: Page, key: RowKey): Rect[] {
  if (key !== "lines") return page.findings.filter((f) => f.key === key).map((f) => around(f.rects));
  return page.findings
    .filter((f) => f.key.startsWith("code:") || f.key.startsWith("qty:"))
    .slice(0, MOST_PIECES)
    .map((f) => around(f.rects));
}

/** A small picture of one place on the page. */
function cut(page: Page, r: Rect): string {
  const { still } = page;
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [Math.max(1, Math.round(r.w * still.width)), Math.max(1, Math.round(r.h * still.height))];
  canvas.getContext("2d")!.drawImage(still, r.x * still.width, r.y * still.height, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.8);
}

/** From the picture (0 to 1 across) to CSS pixels in the view, where the video is cropped to fill it. */
function lens(video: HTMLVideoElement): Plane {
  const [w, h] = [video.clientWidth, video.clientHeight];
  const scale = Math.max(w / video.videoWidth, h / video.videoHeight);
  const across = video.videoWidth * scale;
  return [across, 0, (w - across) / 2, 0, across, (h - video.videoHeight * scale) / 2, 0, 0, 1];
}

function onScreen(view: Plane | null, page: Page, r: Rect, video: HTMLVideoElement | null) {
  if (!view || !video?.videoWidth) return null;
  const m = chain(lens(video), view);
  const box = video.getBoundingClientRect();
  const corners = [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].map(([x, y]) => at(m, x!, y! * page.shape));
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const [left, top] = [Math.min(...xs), Math.min(...ys)];
  if (left > box.width || top > box.height || Math.max(...xs) < 0 || Math.max(...ys) < 0) return null;
  return { left: box.left + left, top: box.top + top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

/** Everything drawn over the live picture. It is redrawn with the screen, from where the paper is now. */
function Overlay({ reader, video }: { reader: LiveReader; video: React.RefObject<HTMLVideoElement | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let frame = 0;
    /** When each box appeared, for it to grow into place. */
    const born = new Map<string, number>();
    const still = calm();
    const paint = (now: number) => {
      frame = requestAnimationFrame(paint);
      const [el, source] = [canvas.current, video.current];
      if (!el || !source?.videoWidth) return;
      const dense = Math.min(2, window.devicePixelRatio || 1);
      const [w, h] = [source.clientWidth, source.clientHeight];
      if (el.width !== Math.round(w * dense) || el.height !== Math.round(h * dense)) [el.width, el.height] = [Math.round(w * dense), Math.round(h * dense)];
      const pen = el.getContext("2d")!;
      pen.setTransform(dense, 0, 0, dense, 0, 0);
      pen.clearRect(0, 0, w, h);
      const { page, reading, wanted, tone, sure } = reader.state;
      const view = reader.viewAt(performance.now());
      if (!view) {
        // Nothing followed yet: corners show where the page should go.
        const [side, tall] = [Math.min(w * 0.92, (h * 0.9) / 1.35), Math.min(h * 0.9, w * 0.92 * 1.35)];
        return corners(pen, [[(w - side) / 2, (h - tall) / 2], [(w + side) / 2, (h - tall) / 2], [(w + side) / 2, (h + tall) / 2], [(w - side) / 2, (h + tall) / 2]], tone === "fix" ? "#f5b326" : "#ffffff", 34);
      }
      const m = chain(lens(source), view);
      const quad = (l: number, t: number, r: number, b: number) => [at(m, l, t), at(m, r, t), at(m, r, b), at(m, l, b)] as Corner[];
      const area = (r: Region) => quad(r.left, r.top, r.right, r.bottom);

      if (page) {
        pen.fillStyle = `rgb(91 157 240 / ${tone === "done" ? 0.1 : 0.2})`;
        pen.beginPath();
        // The latest look at each part covers the older ones.
        const looks = [page.looks[0]!, ...page.looks.slice(1).slice(-2)];
        for (const word of looks.flatMap((l) => l.words.flat())) {
          // A hand or a fold read as one huge letter isn't print.
          if ((word.confidence ?? 0) < 35 || word.h * page.shape > 0.05 || !/[A-Za-z0-9]/.test(word.text)) continue;
          outline(pen, quad(word.x, word.y * page.shape, word.x + word.w, (word.y + word.h) * page.shape));
        }
        pen.fill("nonzero");
      }
      if (reading) beam(pen, area(reading), still ? 0.5 : (1 - Math.cos((now / 1300) * Math.PI)) / 2);
      if (wanted) corners(pen, area(wanted), "#f5b326", 26);
      if (!page) return;
      for (const f of page.findings) {
        const kind = (f.key.includes(":") ? "lines" : f.key) as RowKey;
        const id = `${page.number}-${f.key}`;
        if (!born.has(id)) born.set(id, now);
        const grown = still ? 1 : Math.min(1, (now - born.get(id)!) / 260);
        const pad = 0.004 + (1 - grown) * 0.03;
        pen.strokeStyle = sure.has(kind) ? "#2fa55e" : "#ffc21a";
        pen.lineWidth = f.key.startsWith("serials") ? 1.5 : 2.5;
        pen.globalAlpha = grown;
        pen.lineJoin = "round";
        pen.beginPath();
        for (const r of f.rects) outline(pen, quad(r.x - pad, r.y * page.shape - pad, r.x + r.w + pad, (r.y + r.h) * page.shape + pad));
        pen.stroke();
        if (kind !== "lines") tag(pen, LABEL[kind], quad(f.rects[0]!.x - pad, f.rects[0]!.y * page.shape - pad, 1, 1)[0]!, pen.strokeStyle);
        pen.globalAlpha = 1;
      }
    };
    frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, [reader, video]);
  return <canvas ref={canvas} aria-hidden />;
}

type Corner = [number, number];

function outline(pen: CanvasRenderingContext2D, q: Corner[]): void {
  q.forEach(([x, y], i) => (i ? pen.lineTo(x, y) : pen.moveTo(x, y)));
  pen.closePath();
}

function tag(pen: CanvasRenderingContext2D, text: string, [x, y]: Corner, colour: string | CanvasGradient | CanvasPattern): void {
  pen.font = '650 12px "Atkinson Hyperlegible Next Variable", system-ui, sans-serif';
  const width = pen.measureText(text).width + 10;
  pen.fillStyle = colour;
  pen.beginPath();
  pen.roundRect(x - 1, y - 19, width, 17, 3);
  pen.fill();
  pen.fillStyle = colour === "#ffc21a" ? "#1b2127" : "#ffffff";
  pen.fillText(text, x + 4, y - 6);
}

function corners(pen: CanvasRenderingContext2D, q: Corner[], colour: string, long: number): void {
  pen.strokeStyle = colour;
  pen.lineWidth = 3.5;
  pen.lineCap = pen.lineJoin = "round";
  pen.beginPath();
  for (let i = 0; i < 4; i++) {
    const [p, a, b] = [q[i]!, q[(i + 3) % 4]!, q[(i + 1) % 4]!];
    const step = ([x, y]: Corner): Corner => {
      const d = Math.hypot(x - p[0], y - p[1]) || 1;
      const k = Math.min(long, d / 3) / d;
      return [p[0] + (x - p[0]) * k, p[1] + (y - p[1]) * k];
    };
    pen.moveTo(...step(a));
    pen.lineTo(...p);
    pen.lineTo(...step(b));
  }
  pen.stroke();
}

/** The light sweeping the part being read, held to the paper. */
function beam(pen: CanvasRenderingContext2D, q: Corner[], share: number): void {
  corners(pen, q, "#5b9df0", 24);
  const between = (a: Corner, b: Corner, k: number): Corner => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  const [left, right] = [between(q[0]!, q[3]!, share), between(q[1]!, q[2]!, share)];
  const [left0, right0] = [between(q[0]!, q[3]!, Math.max(0, share - 0.16)), between(q[1]!, q[2]!, Math.max(0, share - 0.16))];
  const glow = pen.createLinearGradient(left0[0], left0[1], left0[0] + (left[0] - left0[0]), left[1]);
  glow.addColorStop(0, "rgb(91 157 240 / 0)");
  glow.addColorStop(1, "rgb(91 157 240 / 0.42)");
  pen.fillStyle = glow;
  pen.beginPath();
  outline(pen, [left0, right0, right, left]);
  pen.fill();
  pen.lineWidth = 2.5;
  pen.beginPath();
  pen.moveTo(...left);
  pen.lineTo(...right);
  pen.stroke();
}

let sound: AudioContext | null = null;
function beep(): void {
  try {
    sound ??= new AudioContext();
    void sound.resume();
    const [tone, volume] = [sound.createOscillator(), sound.createGain()];
    tone.frequency.value = 1100;
    volume.gain.setValueAtTime(0.1, sound.currentTime);
    volume.gain.exponentialRampToValueAtTime(0.001, sound.currentTime + 0.16);
    tone.connect(volume).connect(sound.destination);
    tone.start();
    tone.stop(sound.currentTime + 0.17);
  } catch {
    // No sound on this phone; the green tick still shows.
  }
}

export function ScanButton({ disabled, onSaved }: { disabled: boolean; onSaved: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!canScanLive()) return null;
  return (
    <>
      <button type="button" className="button button-main" disabled={disabled} onClick={() => setOpen(true)}>
        <ScanLine aria-hidden /> Scan invoice
      </button>
      {open && (
        <LiveInvoice
          onClose={() => setOpen(false)}
          onSaved={(id) => {
            setOpen(false);
            onSaved(id);
          }}
        />
      )}
    </>
  );
}
