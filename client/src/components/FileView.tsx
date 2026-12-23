import { useEffect, useRef, useState, type ReactNode } from "react";
import type { LabelRect } from "../ocr/labelFinder";
import { fetchFile, messageOf } from "../api";
import { isWhole, orFromServer, photoUrl } from "../photos";
import { around, type Finding, type Rect } from "../ocr/locate";
import { openPdf, renderPage } from "../ocr/pdf";
import { Viewer } from "./Viewer";

/**
 * Shows the original document or photo, whole, with ways to zoom in (Viewer).
 * `outlines` marks labels on a photo as it was taken. With `onMarks`, tapping the photo adds a
 * mark and tapping a mark removes it, so a person can correct the count. `findings` boxes the
 * values read from an invoice, and `look` is the one being checked. A `photo` of boxes opens as a
 * small copy and gets its full detail when someone zooms in.
 */
export function FileView({
  fileId,
  mime,
  alt,
  photo = false,
  quarterTurns = 0,
  outlines = [],
  onMarks,
  findings = [],
  look = null,
  frame = null,
}: {
  fileId: string;
  mime: string;
  alt: string;
  photo?: boolean;
  quarterTurns?: number;
  outlines?: LabelRect[];
  onMarks?: ((marks: LabelRect[]) => void) | undefined;
  findings?: Finding[];
  look?: string | null;
  frame?: Rect | null;
}) {
  if (onMarks && mime !== "application/pdf") {
    // A new mark is the size of the others, or about a label's size on a typical stack.
    const size = outlines.length > 0 ? middle(outlines.map((o) => o.w)) : 0.12;
    const height = outlines.length > 0 ? middle(outlines.map((o) => o.h)) : 0.1;
    return (
      <div className="file-view is-marking">
        <div
          className="outlined"
          onClick={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const x = (e.clientX - box.left) / box.width;
            const y = (e.clientY - box.top) / box.height;
            const clamp = (n: number, span: number) => Math.min(Math.max(n - span / 2, 0), 1 - span);
            onMarks([...outlines, { x: clamp(x, size), y: clamp(y, height), w: size, h: height }]);
          }}
        >
          <img src={photo ? photoUrl(fileId) : `/api/files/${fileId}`} alt={alt} draggable={false} onError={orFromServer(fileId)} />
          {outlines.map((r, i) => (
            <button
              key={`${r.x}-${r.y}`}
              type="button"
              className="outline"
              style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%`, animationDelay: "0s" }}
              aria-label={`Remove box ${i + 1}`}
              onClick={(e) => {
                e.stopPropagation();
                onMarks(outlines.filter((_, j) => j !== i));
              }}
            >
              <b>{i + 1}</b>
            </button>
          ))}
        </div>
      </div>
    );
  }
  const boxes = (page: number) =>
    findings
      .filter((f) => f.page === page)
      .flatMap((f) => f.rects.map((r, i) => <span key={`${f.key}-${i}`} className={`found ${f.key === look ? "is-looked" : ""}`} style={place(r)} />));
  const looked = findings.find((f) => f.key === look);
  const spot = looked && around(looked.rects);
  // Pages are stacked, so a place on page 3 is two pages further down.
  const target = spot ? { ...spot, y: spot.y + looked.page - 1 } : null;
  if (mime === "application/pdf") return <PdfPages fileId={fileId} boxes={boxes} target={target} />;
  return <Photo key={fileId} fileId={fileId} small={photo} alt={alt} turns={outlines.length > 0 ? 0 : quarterTurns} frame={frame} target={target} outlines={outlines} boxes={boxes(1)} />;
}

const place = (r: Rect) => ({ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });

function Photo({ fileId, small, alt, turns, frame, target, outlines, boxes }: { fileId: string; small: boolean; alt: string; turns: number; frame: Rect | null; target: Rect | null; outlines: LabelRect[]; boxes: ReactNode }) {
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [first] = useState(() => (small ? photoUrl(fileId) : `/api/files/${fileId}`));
  const [whole, look] = useWhole(fileId, small && !isWhole(first));
  const sideways = turns % 2 !== 0;
  const ratio = natural && (sideways ? natural.h / natural.w : natural.w / natural.h);
  return (
    <Viewer ratio={ratio} frame={frame} target={target} onCloser={look}>
      <div className={`sheet-page ${small && !natural ? "is-coming" : ""}`} style={{ aspectRatio: ratio ?? 0.7 }}>
        <img
          src={whole ?? first}
          alt={alt}
          draggable={false}
          // Only the photos near the screen load, so the ones being looked at come first.
          loading={small ? "lazy" : undefined}
          decoding={small ? "async" : undefined}
          onError={small && !whole ? orFromServer(fileId) : undefined}
          // The original has the same shape as its small copy: taking its size too would undo the zoom.
          onLoad={(e) => (small && natural) || setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          // A picture turned on its side is as wide as the page is tall.
          style={{ width: sideways && natural ? `${(natural.w / natural.h) * 100}%` : "100%", rotate: `${turns * 90}deg` }}
        />
        {outlines.map((r, i) => (
          // Outlines appear one after another, the way a person counts.
          <span key={i} className="outline" style={{ ...place(r), animationDelay: `${Math.min(i * 60, 1500)}ms` }}>
            <b>{i + 1}</b>
          </span>
        ))}
        {boxes}
      </div>
    </Viewer>
  );
}

/** The original of a photo, fetched the first time someone looks closer. Until it's here, the small copy stays. */
function useWhole(fileId: string, wanted: boolean): [string | null, () => void] {
  const [url, setUrl] = useState<string | null>(null);
  const state = useRef<{ asked: boolean; gone: boolean; url: string | null }>({ asked: false, gone: false, url: null });
  useEffect(() => {
    const s = state.current;
    s.gone = false;
    return () => {
      s.gone = true;
      if (s.url) URL.revokeObjectURL(s.url);
    };
  }, []);
  const look = () => {
    const s = state.current;
    if (!wanted || s.asked) return;
    s.asked = true;
    void (async () => {
      const next = URL.createObjectURL(await fetchFile(fileId));
      const picture = new Image();
      picture.src = next;
      await picture.decode(); // ready to draw, so the swap doesn't flash
      if (s.gone) return URL.revokeObjectURL(next);
      s.url = next;
      setUrl(next);
    })().catch(() => (s.asked = false)); // no signal: tried again at the next zoom
  };
  return [url, look];
}

function middle(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function PdfPages({ fileId, boxes, target }: { fileId: string; boxes: (page: number) => ReactNode; target: Rect | null }) {
  // Pictures, not canvases: browsers shrink a picture smoothly, and a canvas with broken letters.
  const [pages, setPages] = useState<{ url: string; ratio: number }[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const urls: string[] = [];
    setPages([]);
    void (async () => {
      const pdf = await openPdf(await fetchFile(fileId));
      try {
        for (let n = 1; live && n <= Math.min(pdf.numPages, 20); n++) {
          // Short documents are drawn sharper, for zooming in; long ones would fill a phone's memory.
          const canvas = await renderPage(await pdf.getPage(n), pdf.numPages <= 3 ? 2600 : 1800);
          const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.92));
          if (!live || !blob) continue;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          setPages((all) => [...all, { url, ratio: canvas.width / canvas.height }]);
        }
      } finally {
        await pdf.loadingTask.destroy();
      }
    })().catch((e: unknown) => live && setError(messageOf(e)));
    return () => {
      live = false;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [fileId]);
  if (error) return <p className="quiet">This PDF couldn't be shown. {error}</p>;
  return (
    <Viewer ratio={pages[0]?.ratio ?? null} target={target}>
      {pages.map((page, i) => (
        <div key={page.url} className="sheet-page" style={{ aspectRatio: page.ratio }}>
          <img src={page.url} alt={`Page ${i + 1}`} draggable={false} />
          {boxes(i + 1)}
        </div>
      ))}
    </Viewer>
  );
}
