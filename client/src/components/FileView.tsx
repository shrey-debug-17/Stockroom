import { useEffect, useRef, useState } from "react";
import type { LabelRect } from "../../../shared/labelFinder";
import { fetchFile, messageOf } from "../api";
import { openPdf, renderPage } from "../ocr/pdf";

/**
 * Shows the original document beside the form. Tap to zoom in, tap again to fit.
 * `outlines` marks labels on a photo as it was taken. With `onMarks`, tapping the photo adds a
 * mark and tapping a mark removes it, so a person can correct the count.
 */
export function FileView({
  fileId,
  mime,
  alt,
  quarterTurns = 0,
  outlines = [],
  onMarks,
}: {
  fileId: string;
  mime: string;
  alt: string;
  quarterTurns?: number;
  outlines?: LabelRect[];
  onMarks?: ((marks: LabelRect[]) => void) | undefined;
}) {
  const [zoomed, setZoomed] = useState(false);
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
          <img src={`/api/files/${fileId}`} alt={alt} draggable={false} />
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
  return (
    <div className={`file-view ${zoomed ? "is-zoomed" : ""}`}>
      <button type="button" className="file-view-page" onClick={() => setZoomed(!zoomed)} aria-label={zoomed ? "Fit the document to the screen" : "Zoom in on the document"}>
        {mime === "application/pdf" ? (
          <PdfPages fileId={fileId} />
        ) : outlines.length > 0 ? (
          <span className="outlined">
            <img src={`/api/files/${fileId}`} alt={alt} />
            {outlines.map((r, i) => (
              // Outlines appear one after another, the way a person counts.
              <span key={i} className="outline" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%`, animationDelay: `${Math.min(i * 60, 1500)}ms` }}>
                <b>{i + 1}</b>
              </span>
            ))}
          </span>
        ) : (
          <img src={`/api/files/${fileId}`} alt={alt} style={quarterTurns ? { transform: `rotate(${quarterTurns * 90}deg)` } : undefined} />
        )}
      </button>
    </div>
  );
}

function middle(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function PdfPages({ fileId }: { fileId: string }) {
  const holder = useRef<HTMLSpanElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void (async () => {
      const pdf = await openPdf(await fetchFile(fileId));
      try {
        holder.current?.replaceChildren();
        for (let n = 1; live && n <= Math.min(pdf.numPages, 20); n++) {
          const canvas = await renderPage(await pdf.getPage(n), 1800);
          if (live) holder.current?.append(canvas);
        }
      } finally {
        await pdf.loadingTask.destroy();
      }
    })().catch((e: unknown) => live && setError(messageOf(e)));
    return () => {
      live = false;
    };
  }, [fileId]);
  return (
    <>
      {error && <span className="quiet">This PDF couldn't be shown. {error}</span>}
      <span ref={holder} className="pdf-pages" />
    </>
  );
}
