import { Expand, Minus, Plus, ScanSearch, Shrink } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Rect } from "../ocr/locate";

const MOST = 8;

/**
 * A picture or document that opens fully in view. It zooms with the buttons, a tap, a pinch or
 * Ctrl and the wheel, moves by dragging, and can fill the screen.
 */
export function Viewer({
  ratio,
  frame = null,
  target = null,
  onCloser,
  children,
}: {
  /** Width over height of the first page, once known. */
  ratio: number | null;
  /** The part to show first, such as the paper in a photo. The rest is still there. */
  frame?: Rect | null;
  /** A place to bring into view, such as where the value being checked is printed. */
  target?: Rect | null;
  /** Called when someone zooms in or fills the screen: now more detail is worth its download. */
  onCloser?: () => void;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [full, setFull] = useState(false);
  /** The zoom (1 shows the whole first page), and which point of the page goes at which point of the pane. */
  const [view, setView] = useState({ zoom: 1, x: 0.5, y: 0.5, px: 0.5, py: 0.5, smooth: false });
  const { zoom } = view;

  useEffect(() => {
    const el = pane.current!;
    const watch = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const shape = ratio ?? 0.7;
  const whole = Math.min(size.w, size.h * shape);
  const zoomFor = (r: Rect, most = MOST) => Math.min(most, Math.max(1, Math.min(size.w / (r.w * whole), size.h / ((r.h * whole) / shape))));
  const first = frame ? zoomFor(frame, 4) : 1;

  const lookAt = (r: Rect, z: number, smooth = false) => setView({ zoom: z, x: r.x + r.w / 2, y: r.y + r.h / 2, px: 0.5, py: 0.5, smooth });
  const fit = () => lookAt(frame ?? { x: 0, y: 0, w: 1, h: 1 }, first);

  // Opens fitted, and fits again when the pane changes size or the paper has been found.
  const framed = frame ? `${frame.x.toFixed(2)} ${frame.y.toFixed(2)} ${frame.w.toFixed(2)}` : "";
  useLayoutEffect(() => {
    if (size.w > 0 && ratio) fit();
  }, [size.w, size.h, ratio, framed]);

  // Brings the value being checked close enough to read, with some of the page around it.
  const at = target ? `${target.x} ${target.y}` : "";
  useEffect(() => {
    if (!target || size.w === 0) return;
    const roomy = { x: target.x, y: target.y, w: Math.max(target.w * 1.6, 0.45), h: Math.max(target.h * 6, 0.12) };
    lookAt(target, Math.max(first, zoomFor(roomy, 5)), true);
  }, [at]);

  // Scrolls once the new size is laid out.
  useLayoutEffect(() => {
    const [p, s] = [pane.current!, sheet.current!];
    const width = s.offsetWidth;
    p.scrollTo({ left: s.offsetLeft + view.x * width - view.px * p.clientWidth, top: s.offsetTop + (view.y * width) / shape - view.py * p.clientHeight, behavior: view.smooth && !calm() ? "smooth" : "instant" });
  }, [view]);

  /** Zooms while the point under the finger or pointer stays where it is. */
  const zoomAt = (z: number, clientX?: number, clientY?: number) => {
    const [p, s] = [pane.current!, sheet.current!];
    const box = p.getBoundingClientRect();
    const px = clientX === undefined ? 0.5 : (clientX - box.left) / box.width;
    const py = clientY === undefined ? 0.5 : (clientY - box.top) / box.height;
    const width = s.offsetWidth;
    setView({ zoom: Math.min(MOST, Math.max(1, z)), x: (p.scrollLeft + px * p.clientWidth - s.offsetLeft) / width, y: ((p.scrollTop + py * p.clientHeight - s.offsetTop) * shape) / width, px, py, smooth: false });
  };
  const closer = full || zoom > first * 1.2;
  useEffect(() => {
    if (closer) onCloser?.();
  }, [closer]);
  const latest = useRef({ zoom, zoomAt });
  latest.current = { zoom, zoomAt };

  // Pinch and Ctrl+wheel must stop the browser zooming the whole app, which React's listeners can't.
  useEffect(() => {
    const p = pane.current!;
    let pinch: { apart: number; zoom: number } | null = null;
    const spread = (t: TouchList) => Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY);
    const start = (e: TouchEvent) => {
      pinch = e.touches.length === 2 ? { apart: spread(e.touches), zoom: latest.current.zoom } : null;
    };
    const move = (e: TouchEvent) => {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      latest.current.zoomAt((pinch.zoom * spread(e.touches)) / pinch.apart, (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2, (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2);
    };
    const end = () => (pinch = null);
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      latest.current.zoomAt(latest.current.zoom * Math.exp(-e.deltaY / 300), e.clientX, e.clientY);
    };
    p.addEventListener("touchstart", start, { passive: true });
    p.addEventListener("touchmove", move, { passive: false });
    p.addEventListener("touchend", end);
    p.addEventListener("wheel", wheel, { passive: false });
    return () => {
      p.removeEventListener("touchstart", start);
      p.removeEventListener("touchmove", move);
      p.removeEventListener("touchend", end);
      p.removeEventListener("wheel", wheel);
    };
  }, []);

  // The mouse drags the page; a click without a drag zooms in there, or back out.
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const moved = useRef(false);

  /** Fills the screen by moving to the browser's top layer, above the menu, with nothing loaded again. */
  const fill = (on: boolean) => {
    const el = root.current!;
    if (on) {
      el.setAttribute("popover", "manual");
      el.showPopover?.();
    } else {
      el.hidePopover?.();
      el.removeAttribute("popover");
    }
    setFull(on);
  };
  useEffect(() => {
    if (!full) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && fill(false);
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [full]);

  return (
    <div ref={root} className={`viewer ${full ? "is-full" : ""}`} style={{ "--ratio": shape } as React.CSSProperties}>
      <div
        ref={pane}
        className={`viewer-pane ${zoom > first * 1.05 ? "is-close" : ""}`}
        tabIndex={0}
        role="group"
        aria-label="Document. Use the buttons to zoom and the arrow keys to move."
        onPointerDown={(e) => {
          moved.current = false;
          if (e.pointerType !== "mouse" || e.button !== 0) return;
          drag.current = { x: e.clientX, y: e.clientY, left: e.currentTarget.scrollLeft, top: e.currentTarget.scrollTop, moved: false };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
          if (!d.moved) e.currentTarget.setPointerCapture(e.pointerId);
          d.moved = moved.current = true;
          e.currentTarget.scrollTo({ left: d.left - (e.clientX - d.x), top: d.top - (e.clientY - d.y), behavior: "instant" });
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        onClick={(e) => {
          if (moved.current) return;
          if (zoom > first * 1.05) fit();
          else zoomAt(first * 2.4, e.clientX, e.clientY);
        }}
      >
        <div ref={sheet} className="viewer-sheet" style={{ width: whole > 0 ? whole * zoom : "100%" }}>
          {children}
        </div>
      </div>
      <div className="viewer-tools">
        <button type="button" aria-label="Zoom out" disabled={zoom <= 1.01} onClick={() => zoomAt(zoom / 1.4)}>
          <Minus aria-hidden />
        </button>
        <button type="button" aria-label="Zoom in" disabled={zoom >= MOST} onClick={() => zoomAt(zoom * 1.4)}>
          <Plus aria-hidden />
        </button>
        <button type="button" onClick={fit}>
          <ScanSearch aria-hidden /> Fit
        </button>
        <button type="button" onClick={() => fill(!full)}>
          {full ? <Shrink aria-hidden /> : <Expand aria-hidden />} {full ? "Close" : "Full screen"}
        </button>
      </div>
    </div>
  );
}

export const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
