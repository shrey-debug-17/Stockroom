/** Turns a photo into something OCR can read: upright, large enough, grey, evenly lit. */

export interface Region {
  /** Fractions of the page, 0 to 1. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type Source = ImageBitmap | HTMLCanvasElement;

function canvasOf(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("This browser can't process images.");
  return { canvas, context };
}

/**
 * Draws part of a picture at another size. Under half its size it is halved step by step, since not
 * every browser looks at all the pixels when it makes a picture much smaller.
 */
export function resize(to: CanvasRenderingContext2D, source: Source, [x, y, w, h]: [number, number, number, number], width: number, height: number): void {
  let from: Source = source;
  let area = [x, y, w, h] as const;
  while (area[2] > width * 2 && area[3] > height * 2) {
    const half = canvasOf(area[2] / 2, area[3] / 2);
    half.context.imageSmoothingQuality = "high";
    half.context.drawImage(from, ...area, 0, 0, half.canvas.width, half.canvas.height);
    if (from !== source) (from as HTMLCanvasElement).width = 0;
    from = half.canvas;
    area = [0, 0, half.canvas.width, half.canvas.height];
  }
  to.imageSmoothingQuality = "high";
  to.drawImage(from, ...area, 0, 0, width, height);
}

/** Applies the phone's own rotation tag, plus any quarter turns the person added. */
export async function openImage(blob: Blob, quarterTurns = 0): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  // Phone photos can be 50 megapixels; iOS refuses canvases that big and OCR gains nothing.
  const scale = Math.min(1, 3200 / Math.max(bitmap.width, bitmap.height));
  const { canvas, context } = canvasOf(bitmap.width * scale, bitmap.height * scale);
  resize(context, bitmap, [0, 0, bitmap.width, bitmap.height], canvas.width, canvas.height);
  bitmap.close();
  return quarterTurns % 4 === 0 ? canvas : turn(canvas, quarterTurns);
}

/** Crops a region and scales its long side to about `size` pixels. */
export function crop(source: HTMLCanvasElement, region: Region, size: number): HTMLCanvasElement {
  const sx = region.left * source.width;
  const sy = region.top * source.height;
  const sw = Math.max(1, (region.right - region.left) * source.width);
  const sh = Math.max(1, (region.bottom - region.top) * source.height);
  const scale = Math.min(3, size / Math.max(sw, sh));
  const { canvas, context } = canvasOf(sw * scale, sh * scale);
  resize(context, source, [sx, sy, sw, sh], canvas.width, canvas.height);
  return canvas;
}

/** Turns a canvas by any angle, in degrees clockwise, keeping all of it in view. */
export function straighten(source: HTMLCanvasElement, degrees: number): HTMLCanvasElement {
  if (Math.abs(degrees) < 1) return source;
  const a = (degrees * Math.PI) / 180;
  const w = Math.abs(source.width * Math.cos(a)) + Math.abs(source.height * Math.sin(a));
  const h = Math.abs(source.width * Math.sin(a)) + Math.abs(source.height * Math.cos(a));
  const { canvas, context } = canvasOf(w, h);
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate(a);
  context.drawImage(source, -source.width / 2, -source.height / 2);
  return canvas;
}

/** Turns a canvas by quarter turns clockwise. */
export function turn(source: HTMLCanvasElement, quarterTurns: number): HTMLCanvasElement {
  const sideways = quarterTurns % 2 !== 0;
  const { canvas, context } = canvasOf(sideways ? source.height : source.width, sideways ? source.width : source.height);
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((quarterTurns * Math.PI) / 2);
  context.drawImage(source, -source.width / 2, -source.height / 2);
  return canvas;
}

/** Light is measured over blocks of about this many pixels, larger than any print. */
const BLOCK = 40;

/**
 * Greyscale, with shadows and uneven warehouse lighting divided out. The light on each part of the
 * page is averaged here rather than by letting the browser shrink the picture: browsers do that
 * differently, and Safari's way picked out single pixels and rubbed out print.
 */
export function clean(source: HTMLCanvasElement): HTMLCanvasElement {
  const { canvas, context } = canvasOf(source.width, source.height);
  context.drawImage(source, 0, 0);
  const { width: w, height: h } = canvas;
  const page = context.getImageData(0, 0, w, h);
  const px = page.data;

  const across = Math.max(1, Math.round(w / BLOCK));
  const down = Math.max(1, Math.round(h / BLOCK));
  const light = new Float32Array(across * down);
  const count = new Uint32Array(across * down);
  const grey = new Uint8ClampedArray(w * h);
  const block = Uint16Array.from({ length: w }, (_, x) => Math.min(across - 1, Math.floor((x * across) / w)));
  for (let y = 0, i = 0; y < h; y++) {
    const row = Math.min(down - 1, Math.floor((y * down) / h)) * across;
    for (let x = 0; x < w; x++, i++) {
      const value = 0.299 * px[i * 4]! + 0.587 * px[i * 4 + 1]! + 0.114 * px[i * 4 + 2]!;
      grey[i] = value;
      const at = row + block[x]!;
      light[at]! += value;
      count[at]!++;
    }
  }
  for (let i = 0; i < light.length; i++) light[i]! /= Math.max(1, count[i]!);

  // Between the middles of two blocks the light changes evenly from one to the other.
  const place = (at: number, blocks: number, size: number) => Math.max(0, Math.min(blocks - 1, ((at + 0.5) * blocks) / size - 0.5));
  const left = Uint16Array.from({ length: w }, (_, x) => Math.floor(place(x, across, w)));
  const part = Float32Array.from({ length: w }, (_, x) => place(x, across, w) - left[x]!);
  const row = new Float32Array(across + 1);
  for (let y = 0, i = 0; y < h; y++) {
    const at = place(y, down, h);
    const top = Math.floor(at) * across;
    const bottom = Math.min(down - 1, Math.floor(at) + 1) * across;
    for (let c = 0; c < across; c++) row[c] = light[top + c]! + (light[bottom + c]! - light[top + c]!) * (at - Math.floor(at));
    row[across] = row[across - 1]!;
    for (let x = 0; x < w; x++, i++) {
      const c = left[x]!;
      const around = row[c]! + (row[c + 1]! - row[c]!) * part[x]!;
      // Dark surroundings (a black header band) are left alone instead of being blown out.
      const flat = around > 60 ? (grey[i]! / around) * 235 : grey[i]!;
      px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = (flat - 128) * 1.25 + 136;
      px[i * 4 + 3] = 255;
    }
  }
  context.putImageData(page, 0, 0);
  return canvas;
}

/**
 * Whitens the ruled lines of a table (long straight runs of dark pixels), left on a cleaned
 * canvas. In single-block mode OCR reads a row's borders as letters and loses the row; without
 * them it reads the cells left to right. Text strokes are far shorter than any border.
 */
export function unrule(source: HTMLCanvasElement): HTMLCanvasElement {
  const { width: w, height: h } = source;
  const context = source.getContext("2d", { willReadFrequently: true })!;
  const image = context.getImageData(0, 0, w, h);
  const px = image.data;
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) dark[i] = px[i * 4]! < 150 ? 1 : 0;
  const line = new Uint8Array(w * h);
  const across = Math.round(w * 0.06);
  const down = Math.round(Math.max(h * 0.06, w * 0.025));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; ) {
      if (!dark[y * w + x]) { x++; continue; }
      let end = x;
      while (end < w && dark[y * w + end]) end++;
      if (end - x >= across) line.fill(1, y * w + x, y * w + end);
      x = end;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; ) {
      if (!dark[y * w + x]) { y++; continue; }
      let end = y;
      while (end < h && dark[end * w + x]) end++;
      if (end - y >= down) for (let k = y; k < end; k++) line[k * w + x] = 1;
      y = end;
    }
  }
  // A border's anti-aliased edge is a pixel or two wider than its dark core.
  const grow = 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (line[y * w + x] !== 1) continue;
      for (let dy = -grow; dy <= grow; dy++) {
        for (let dx = -grow; dx <= grow; dx++) {
          const yy = y + dy, xx = x + dx;
          if (yy >= 0 && yy < h && xx >= 0 && xx < w && line[yy * w + xx] === 0) line[yy * w + xx] = 2;
        }
      }
    }
  }
  for (let i = 0; i < w * h; i++) if (line[i]) px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 255;
  context.putImageData(image, 0, 0);
  return source;
}
