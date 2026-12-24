/**
 * Barcodes and QR codes, found by how they look. Print standing next to one is lost when the text
 * reader takes the row for one line ("NX-PF0630 ||||||| Ro"), so they are painted over before reading.
 *
 * In a code nearly every row of pixels changes between light and dark many times, over an area about
 * as wide as it is tall. Lines of print have empty rows between them, and large letters few strokes.
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const CELL = 8;
/** Heights a code can have, in pixels. Each is looked for as a square, which slides over the picture. */
const HEIGHTS = [40, 56, 80, 112, 160, 224];

/** `dark` says of each pixel whether it is print. */
export function findPrintedCodes(dark: Uint8Array, width: number, height: number): Box[] {
  const cols = Math.floor(width / CELL);
  // Changes per row and cell, added up along the row; and rows with any change in or next to a cell, added up down the picture.
  const along = new Uint32Array((cols + 1) * height);
  const down = new Uint32Array(cols * (height + 1));
  const changes = new Uint8Array(cols);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let c = 0; c < cols; c++) {
      let n = 0;
      for (let x = c * CELL + 1; x <= (c + 1) * CELL && x < width; x++) if (dark[row + x] !== dark[row + x - 1]) n++;
      changes[c] = n;
      along[y * (cols + 1) + c + 1] = along[y * (cols + 1) + c]! + n;
    }
    for (let c = 0; c < cols; c++) {
      const any = changes[c]! + (changes[c - 1] ?? 0) + (changes[c + 1] ?? 0) > 0 ? 1 : 0;
      down[(y + 1) * cols + c] = down[y * cols + c]! + any;
    }
  }

  const code = new Uint8Array(cols * height);
  for (const tall of HEIGHTS) {
    const wide = tall / CELL;
    if (tall > height || wide > cols) continue;
    for (let c = 0; c + wide <= cols; c++) {
      const inRow = (y: number) => along[y * (cols + 1) + c + wide]! - along[y * (cols + 1) + c]!;
      let busy = 0;
      let total = 0;
      for (let y = 0; y < height; y++) {
        const n = inRow(y);
        busy += n >= 4 ? 1 : 0;
        total += n;
        if (y >= tall) {
          const gone = inRow(y - tall);
          busy -= gone >= 4 ? 1 : 0;
          total -= gone;
        }
        if (y < tall - 1 || (y - tall) % 4 !== 3 || busy < 0.92 * tall || total < 8 * tall) continue;
        // Only the part of the square that the code fills.
        for (let k = c; k < c + wide; k++) {
          if (down[(y + 1) * cols + k]! - down[(y + 1 - tall) * cols + k]! < 0.6 * tall) continue;
          for (let r = y + 1 - tall; r <= y; r++) code[r * cols + k] = 1;
        }
      }
    }
  }

  // A code found in part is followed to its ends, over gaps of up to three cells: guard bars, a patch of glare.
  const full = (c: number, b: Box) => c >= 0 && c < cols && down[(b.y + b.h) * cols + c]! - down[b.y * cols + c]! >= 0.6 * b.h;
  return boxesOf(code, cols, height).map((b) => {
    let left = b.x / CELL;
    let right = left + b.w / CELL - 1;
    for (let gap = 1; gap <= 4; ) full(left - gap, b) ? ((left -= gap), (gap = 1)) : gap++;
    for (let gap = 1; gap <= 4; ) full(right + gap, b) ? ((right += gap), (gap = 1)) : gap++;
    return { ...b, x: left * CELL, w: (right - left + 1) * CELL };
  });
}

function boxesOf(code: Uint8Array, cols: number, height: number): Box[] {
  const out: Box[] = [];
  const stack: number[] = [];
  for (let start = 0; start < code.length; start++) {
    if (code[start] !== 1) continue;
    let [left, top, right, bottom] = [cols, height, 0, 0];
    code[start] = 2;
    stack.push(start);
    while (stack.length > 0) {
      const i = stack.pop()!;
      const c = i % cols;
      const y = (i - c) / cols;
      left = Math.min(left, c);
      right = Math.max(right, c);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      for (const j of [c > 0 ? i - 1 : -1, c < cols - 1 ? i + 1 : -1, i - cols, i + cols]) {
        if (code[j] !== 1) continue;
        code[j] = 2;
        stack.push(j);
      }
    }
    out.push({ x: left * CELL, y: top, w: (right - left + 1) * CELL, h: bottom - top + 1 });
  }
  return out;
}

/** Whether print runs up or down a picture. Letters and barcodes have more upright strokes than flat ones. */
export function runsSideways(dark: Uint8Array, width: number, height: number): boolean {
  let [across, down] = [0, 0];
  for (let y = 1; y < height; y += 2) {
    for (let x = 1; x < width; x += 2) {
      const i = y * width + x;
      if (dark[i] !== dark[i - 1]) across++;
      if (dark[i] !== dark[i - width]) down++;
    }
  }
  return down > 1.15 * across;
}

/** Which pixels of a cleaned picture are print. */
function printOn(canvas: HTMLCanvasElement): Uint8Array {
  const px = canvas.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, canvas.width, canvas.height).data;
  return Uint8Array.from({ length: canvas.width * canvas.height }, (_, i) => (px[i * 4]! < 160 ? 1 : 0));
}

export const isSideways = (canvas: HTMLCanvasElement) => runsSideways(printOn(canvas), canvas.width, canvas.height);

/** Paints the codes on a cleaned picture white, in place. */
export function hideCodes(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const found = findPrintedCodes(printOn(canvas), canvas.width, canvas.height);
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.fillStyle = "#fff";
  for (const b of found) context.fillRect(b.x - 2, b.y - 1, b.w + 4, b.h + 2);
  return canvas;
}
