import { useEffect, useRef, useState } from "react";
import { fetchFile, messageOf } from "../api";
import { openPdf, renderPage } from "../ocr/pdf";

/** Shows the original document beside the form. Tap to zoom in, tap again to fit. */
export function FileView({ fileId, mime, alt, quarterTurns = 0 }: { fileId: string; mime: string; alt: string; quarterTurns?: number }) {
  const [zoomed, setZoomed] = useState(false);
  return (
    <div className={`file-view ${zoomed ? "is-zoomed" : ""}`}>
      <button type="button" className="file-view-page" onClick={() => setZoomed(!zoomed)} aria-label={zoomed ? "Fit the document to the screen" : "Zoom in on the document"}>
        {mime === "application/pdf" ? (
          <PdfPages fileId={fileId} />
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
