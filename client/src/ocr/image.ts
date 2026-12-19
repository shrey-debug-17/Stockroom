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

/** Applies the phone's own rotation tag, plus any quarter turns the person added. */
export async function openImage(blob: Blob, quarterTurns = 0): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  const sideways = quarterTurns % 2 !== 0;
  // Phone photos can be 50 megapixels; iOS refuses canvases that big and OCR gains nothing.
  const scale = Math.min(1, 3200 / Math.max(bitmap.width, bitmap.height));
  const [w, h] = [bitmap.width * scale, bitmap.height * scale];
  const { canvas, context } = canvasOf(sideways ? h : w, sideways ? w : h);
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((quarterTurns * Math.PI) / 2);
  context.drawImage(bitmap, -w / 2, -h / 2, w, h);
  bitmap.close();
  return canvas;
}

/** Crops a region and scales its long side to about `size` pixels. */
export function crop(source: HTMLCanvasElement, region: Region, size: number): HTMLCanvasElement {
  const sx = region.left * source.width;
  const sy = region.top * source.height;
  const sw = Math.max(1, (region.right - region.left) * source.width);
  const sh = Math.max(1, (region.bottom - region.top) * source.height);
  const scale = Math.min(3, size / Math.max(sw, sh));
  const { canvas, context } = canvasOf(sw * scale, sh * scale);
  context.imageSmoothingQuality = "high";
  context.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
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

/** Greyscale, with shadows and uneven warehouse lighting divided out. */
export function clean(source: HTMLCanvasElement): HTMLCanvasElement {
  const { canvas, context } = canvasOf(source.width, source.height);
  context.drawImage(source, 0, 0);

  const small = canvasOf(source.width / 40, source.height / 40);
  small.context.imageSmoothingQuality = "high";
  small.context.drawImage(source, 0, 0, small.canvas.width, small.canvas.height);
  const light = canvasOf(source.width, source.height);
  light.context.imageSmoothingQuality = "high";
  light.context.drawImage(small.canvas, 0, 0, light.canvas.width, light.canvas.height);

  const page = context.getImageData(0, 0, canvas.width, canvas.height);
  const lighting = light.context.getImageData(0, 0, canvas.width, canvas.height).data;
  const px = page.data;
  for (let i = 0; i < px.length; i += 4) {
    const grey = 0.299 * px[i]! + 0.587 * px[i + 1]! + 0.114 * px[i + 2]!;
    const around = 0.299 * lighting[i]! + 0.587 * lighting[i + 1]! + 0.114 * lighting[i + 2]!;
    // Dark surroundings (a black header band) are left alone instead of being blown out.
    const flat = around > 60 ? (grey / around) * 235 : grey;
    const value = (flat - 128) * 1.25 + 136;
    px[i] = px[i + 1] = px[i + 2] = value;
    px[i + 3] = 255;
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
