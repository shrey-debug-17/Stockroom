import { api, uploadFile } from "../api";
import { locate, printedArea } from "../ocr/locate";
import { keepBoxes } from "../readings";
import { jpegOf, type LiveReader, type Picture } from "./reader";

/**
 * Saves a live scan as an invoice: the pages as its document, and the text already read. When a
 * scan is finished early, only the picture is saved, and it is read like any photographed invoice.
 */
export async function saveScan(reader: LiveReader): Promise<string> {
  const { pages, text, photo } = reader.result();
  const name = `scan-${Date.now()}`;
  const pictures = await Promise.all(photo ? [jpegOf(photo)] : pages.map((p) => p.saved ?? jpegOf(p.still)));
  const file = pictures.length === 1 ? new File([pictures[0]!.data], `${name}.jpg`, { type: "image/jpeg" }) : new File([await pdfOf(pictures)], `${name}.pdf`, { type: "application/pdf" });
  const id = await api.invoices.create.mutate({ fileId: await uploadFile(file) });
  if (!text) return id;
  try {
    await api.invoices.applyReading.mutate({ id, text, replace: false });
    const words = pages.flatMap((p) => p.looks.flatMap((l) => l.words));
    keepBoxes(id, locate(words, await api.invoices.get.query({ id })), printedArea(words));
  } catch (error) {
    // The picture is saved, so opening the invoice reads it the usual way.
    console.error("Saving the scanned values failed", error);
  }
  return id;
}

/** A PDF with one picture on each page: the least a PDF can be. */
export async function pdfOf(pictures: Picture[]): Promise<Blob> {
  const parts: (string | ArrayBuffer)[] = [];
  const starts: number[] = [];
  let size = 0;
  const add = (part: string | ArrayBuffer) => {
    parts.push(part);
    size += typeof part === "string" ? part.length : part.byteLength;
  };
  const object = (n: number, body: string) => {
    starts[n] = size;
    add(`${n} 0 obj\n${body}`);
  };
  add("%PDF-1.4\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  object(2, `<< /Type /Pages /Count ${pictures.length} /Kids [${pictures.map((_, i) => `${3 + i * 3} 0 R`).join(" ")}] >>\nendobj\n`);
  for (const [i, p] of pictures.entries()) {
    const n = 3 + i * 3;
    // A4's width in points, and as tall as the picture needs.
    const [w, h] = [595, Math.round((595 * p.height) / p.width)];
    const page = `q ${w} 0 0 ${h} 0 0 cm /P Do Q`;
    const data = await p.data.arrayBuffer();
    object(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /P ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>\nendobj\n`);
    object(n + 1, `<< /Length ${page.length} >>\nstream\n${page}\nendstream\nendobj\n`);
    object(n + 2, `<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${data.byteLength} >>\nstream\n`);
    add(data);
    add("\nendstream\nendobj\n");
  }
  const table = size;
  const count = 3 + pictures.length * 3;
  add(`xref\n0 ${count}\n0000000000 65535 f \n${starts.slice(1).map((s) => `${String(s).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`);
  return new Blob(parts, { type: "application/pdf" });
}
