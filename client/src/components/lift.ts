const FLIGHT = 640;
const PAD = 4;

/** A place on the screen, in CSS pixels. */
interface Place {
  left: number;
  top: number;
  width: number;
  height: number;
}
/** A picture shown at width × height, with the wanted piece at x, y. */
interface Sheet {
  url: string;
  width: number;
  height: number;
  x: number;
  y: number;
}

/** Lifts a piece of a picture off the page and sets it down on its row. `inside` is the open dialog, if any: only that is in front. */
export async function fly(from: Place, sheet: Sheet, row: HTMLElement, inside: HTMLElement = document.body): Promise<void> {
  const [width, height] = [from.width + PAD * 2, from.height + PAD * 2];
  const piece = document.createElement("div");
  piece.className = "lifted";
  Object.assign(piece.style, {
    left: `${from.left - PAD}px`,
    top: `${from.top - PAD}px`,
    width: `${width}px`,
    height: `${height}px`,
    backgroundImage: `url(${sheet.url})`,
    backgroundSize: `${sheet.width}px ${sheet.height}px`,
    backgroundPosition: `${PAD - sheet.x}px ${PAD - sheet.y}px`,
  });
  inside.append(piece);
  const value = (row.querySelector(".scan-value") ?? row).getBoundingClientRect();
  const size = Math.min(1.6, 26 / height, Math.max(value.width, 120) / width);
  const dx = value.left - from.left + PAD;
  const dy = value.top + value.height / 2 - (from.top - PAD) - (height * size) / 2;
  const lift = Math.min(1.35, Math.max(1.06, 40 / height));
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
