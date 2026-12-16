import { useEffect, useRef, useState } from "react";
import type { LabelRect } from "../../../shared/labelFinder";
import { fetchFile, messageOf } from "../api";
import { openPdf, renderPage } from "../ocr/pdf";

/** Shows the original document beside the form. Tap to zoom in, tap again to fit. */
/** `outlines` marks found labels on an image that is shown unturned. */
export function FileView({ fileId, mime, alt, quarterTurns = 0, outlines = [] }: { fileId: string; mime: string; alt: string; quarterTurns?: number; outlines?: LabelRect[] }) {
  const [zoomed, setZoomed] = useState(false);
  return (
    <div className={`file-view ${zoomed ? "is-zoomed" : ""}`}>
      <button type="button" className="file-view-page" onClick={() => setZoomed(!zoomed)} aria-label={zoomed ? "Fit the document to the screen" : "Zoom in on the document"}>
        {mime === "application/pdf" ? (
          <PdfPages fileId={fileId} />
        ) : quarterTurns === 0 && outlines.length > 0 ? (
          <span className="outlined">
            <img src={`/api/files/${fileId}`} alt={alt} />
            {outlines.map((r, i) => (
              <span key={i} className="outline" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}>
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
