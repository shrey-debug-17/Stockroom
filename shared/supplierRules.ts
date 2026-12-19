import { findDates } from "./dates";
import { COUNT_UNIT_PATTERN, UNIT as UNIT_WORD, normaliseUnit, roundQty } from "./quantity";

/**
 * Reading rules for the suppliers whose invoices arrive most often. Each one knows where that
 * supplier prints its invoice number, its date and its product rows, which the general reader
 * can only guess at. A rule that finds nothing hands back to the general reader, field by field.
 * Phone photos come through OCR, so every pattern allows the slips it makes: O for 0, I for 1,
 * a caret read as * or A, a stray | from a table line.
 */

export interface RuleLine {
  productCode: string;
  description: string;
  orderedQty: number | null;
  unit: string;
}

export interface SupplierRule {
  /** The supplier as it's saved, however OCR spelled the heading. */
  name: string;
  /** Text only this supplier prints: its own name or its invoice number. */
  marks: RegExp[];
  number(text: string): string;
  date(lines: string[], number: string): string | null;
  /** Product rows in one pass of text, or none when the layout wasn't recognised. */
  rows(lines: string[]): RuleLine[];
  /** Lines for a service rather than goods. Nothing arrives, so there's nothing to receive. */
  service?: RegExp;
}

/* ---------------------------------------------------------------- helpers */

const O = "[O0]";
const SLASH = "\\s*[/|]\\s*";

/** "AUTO/26-27/3316": a prefix, the financial year and a serial, as most Indian invoices number. */
function yearNumber(prefix: string): (text: string) => string {
  const pattern = new RegExp(`(?<![A-Z0-9])(${prefix})${SLASH}(\\d{2})\\s*-\\s*(\\d{2})${SLASH}(\\d{1,7})(?!\\d)`, "i");
  return (text) => {
    const m = pattern.exec(text);
    return m ? `${m[1]!.toUpperCase().replace(/0/g, "O")}/${m[2]}-${m[3]}/${m[4]}` : "";
  };
}

const num = (s: string) => Number(s.replace(/[,\s]/g, ""));

/** The first date on the line holding the invoice number, after it, or on the line below. */
function dateBeside(lines: string[], number: string): string | null {
  if (!number) return null;
  const key = number.replace(/[^A-Z0-9]/gi, "").toUpperCase();
  const at = lines.findIndex((l) => l.replace(/[^A-Z0-9]/gi, "").toUpperCase().includes(key));
  if (at < 0) return null;
  const line = lines[at]!;
  const digits = line.search(new RegExp(key.slice(-4)));
  const after = findDates(line).find((d) => d.index > Math.max(digits, 0));
  return after?.iso ?? findDates(lines[at + 1] ?? "")[0]?.iso ?? null;
}

/** A date after a label such as "Invoice Date". */
function dateAfterLabel(lines: string[], label: RegExp): string | null {
  for (let i = 0; i < lines.length; i++) {
    const m = label.exec(lines[i]!);
    if (!m) continue;
    const same = findDates(lines[i]!.slice(m.index + m[0].length))[0];
    if (same) return same.iso;
    const below = findDates(lines[i + 1] ?? "")[0];
    if (below) return below.iso;
  }
  return null;
}

const ROWS_END =
  /^\W*(?:sub\s*)?total\b|\b(?:interest|[il1]gst|cgst|sgst|taxable\s+value|amount\s+chargeable|round(?:ed)?\s*off|grand\s+total|declaration|packaging\s+and\s+forwarding)\b/i;
const TABLE_HEAD = /\b(?:description|item\s+code|hsn|qty|quantity)\b/i;
/** The top of a new page: "Page 2 of 6", "Page 2", "continued". */
export const PAGE_BREAK = /\bpage\s*(?:no\.?\s*)?\d+(?:\s*(?:of|\/)\s*\d+)?\b|\bcontinued\b/i;

/**
 * The lines of the product table, from its heading to its totals. A long invoice carries on over
 * several pages, each repeating the supplier, the buyer and the column headings, so those are
 * skipped and the rows carry on. Some PDFs repeat the whole invoice for the transporter and the
 * supplier instead; those copies come after the totals, so only the first is read.
 */
function tableLines(lines: string[]): string[] {
  const start = lines.findIndex((l) => TABLE_HEAD.test(l));
  if (start < 0) return lines.filter((l) => !ROWS_END.test(l));
  const rows: string[] = [];
  let pageTop = false;
  for (const line of lines.slice(start + 1)) {
    if (PAGE_BREAK.test(line)) pageTop = true;
    // The column headings mention IGST and CGST, so they're checked before the totals.
    else if (TABLE_HEAD.test(line)) pageTop = false;
    else if (pageTop) continue;
    else if (ROWS_END.test(line) && rows.length > 0) break;
    else rows.push(line);
  }
  return rows;
}

/** A product code: letters and digits together, four characters or more. */
const isCode = (s: string) => s.length >= 4 && s.length <= 40 && /[A-Z]/i.test(s) && /\d/.test(s);

/** An HSN code, or what OCR made of one: eight characters, mostly digits. */
const isHsn = (s: string) => /^[\dOoSsBIl|]{6,8}$/.test(s) || (s.length >= 6 && s.length <= 9 && (s.match(/\d/g) ?? []).length >= 4 && !/-/.test(s));

const UNIT = `(?:${COUNT_UNIT_PATTERN})`;

/* -------------------------------------------------------------- Autonics */

/**
 * Autonics: one line per product. The description is the model and its options joined by
 * carets, "B2PB-B1D^24VDC^CAP NO PRINTING", then HSN, quantity, rate, discount and amount. OCR
 * often reads the caret as * or as the letter A.
 */
const AUTONICS_TAIL = /(\d[\d,]*)\s+([\d,]+\.\d{2})\S*\s+[\d.]+\s*%\S*\s+([\d,]+\.\d{2})\S*\s*$/;
const CARET = /[\^*~°]/;

export function autonicsModel(description: string): { model: string; options: string } {
  const text = description.replace(/^[^A-Z0-9]+/i, "").trim();
  const caret = text.search(CARET);
  let model = caret > 0 ? text.slice(0, caret) : (text.split(/\s+/)[0] ?? "");
  let options = caret > 0 ? text.slice(caret + 1) : text.slice(model.length);
  if (caret <= 0) {
    // The caret was lost altogether: the options start at the supply voltage, "B2PB-B1D24VDC".
    const volts = /(?<=^[A-Z0-9][A-Z0-9-]{2,}[A-Z])(\d{2,3}(?:-\d{2,3})?V(?:DC|AC)?)/i.exec(model);
    if (volts) {
      options = model.slice(volts.index) + options;
      model = model.slice(0, volts.index);
    }
  }
  options = options
    .replace(new RegExp(CARET.source, "g"), " ")
    // A caret read as A between two options: "24VDCACAP".
    .replace(/(\d+V(?:DC|AC))A?(?=[A-Z]{2})/gi, "$1 ")
    .replace(/\s+/g, " ")
    .trim();
  return { model: model.replace(/[^A-Z0-9)]+$/i, ""), options };
}

const autonics: SupplierRule = {
  name: "Autonics Automation India Pvt. Ltd.",
  marks: [new RegExp(`aut${O}nics\\s+aut${O}mat`, "i"), new RegExp(`(?<![A-Z0-9])AUT${O}${SLASH}\\d{2}\\s*-\\s*\\d{2}${SLASH}\\d`, "i")],
  number: yearNumber(`AUT${O}`),
  date: dateBeside,
  rows(lines) {
    const rows: RuleLine[] = [];
    for (const line of tableLines(lines)) {
      const tail = AUTONICS_TAIL.exec(line);
      if (!tail) continue;
      const head = line.slice(0, tail.index).replace(/^\W*\d{1,3}(?=\W)\W*/, "").trim().split(/\s+/);
      // The HSN column, however OCR read it ("85311090", "es3t1oe0").
      const last = head.at(-1)!;
      if (head.length > 1 && (isHsn(last) || ((last.match(/\d/g) ?? []).length >= 3 && !/-/.test(last)))) head.pop();
      const { model, options } = autonicsModel(head.join(" "));
      if (!isCode(model)) continue;
      rows.push({ productCode: model, description: options, orderedQty: roundQty(num(tail[1]!)), unit: UNIT_WORD });
    }
    return rows;
  },
};

/* ----------------------------------------------------------------- Omron */

/**
 * Omron: Omron's own item code on the row line ("E2B 7032G"), then HSN and the quantity with three
 * decimals. The maker's model is on the line below, cut short with a trailing "OMS-" or "-".
 * Lines after that only name the buyer's PO and pick slips.
 */
const OMRON_ROW = /^\W*\d{1,3}\s+([A-Z0-9][A-Z0-9\-/. ]*?[A-Z0-9])\s+(?:(\S{6,9})\s+)?(\d[\d,]*\.\d{3})(?!\d)/i;

export function omronModel(text: string): string {
  // Only a line that starts with a model, never the top of the next page.
  if (!isCode(text.trim().split(/\s+/)[0] ?? "")) return "";
  return text
    .replace(new RegExp(`\\s+(?:${UNIT})\\b.*$`, "i"), "")
    .replace(/\s+\d[\d,]*\.\d{2}.*$/, "")
    .replace(/(?:\s+BY)?\s+OM[A-Z]{0,2}-?$/i, "")
    .replace(/[-\s]+$/, "")
    .trim();
}

const omron: SupplierRule = {
  name: "Omron Automation Pvt. Ltd.",
  marks: [new RegExp(`${O}MR${O}N\\s+AUT${O}MAT`, "i")],
  number(text) {
    const m = /(?<![A-Z0-9])T[I1l|]\s*-\s*(\d{8})(?!\d)/.exec(text);
    return m ? `TI-${m[1]}` : "";
  },
  date: (lines, number) => dateBeside(lines, number) ?? dateAfterLabel(lines, /\binvoice\s+date\b/i),
  rows(lines) {
    const table = tableLines(lines);
    const rows: RuleLine[] = [];
    table.forEach((line, i) => {
      const m = OMRON_ROW.exec(line);
      if (!m) return;
      let code = m[1]!;
      if (m[2] && !isHsn(m[2])) code = `${code} ${m[2]}`;
      const below = table[i + 1] ?? "";
      const model = /\b(?:po|pick|slip)\b/i.test(below) || OMRON_ROW.test(below) ? "" : omronModel(below);
      rows.push({ productCode: code.trim(), description: isCode(model) ? model : "", orderedQty: roundQty(num(m[3]!)), unit: UNIT_WORD });
    });
    return rows;
  },
};

/* ---------------------------------------------------------------- Avinya */

/**
 * Avinya Engineers: a Tally invoice. Each row reads "1 <description> <HSN> <qty> nos <rate> nos
 * <amount>". Monthly RMS credits are a service, so they're left out: there's nothing to receive.
 */
const TALLY_ROW = new RegExp(`^\\W*\\d{1,3}\\s+(.+?)\\s+(\\S{6,9})\\s+(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT})\\b`, "i");

function tallyRows(lines: string[]): RuleLine[] {
  const rows: RuleLine[] = [];
  for (const line of tableLines(lines)) {
    const m = TALLY_ROW.exec(line);
    if (!m) continue;
    const words = m[1]!.split(/\s+/);
    const code = words.find(isCode) ?? "";
    const description = words.filter((w) => w !== code).join(" ");
    rows.push({ productCode: code, description, orderedQty: roundQty(num(m[3]!)), unit: normaliseUnit(m[4]!) });
  }
  return rows;
}

const avinya: SupplierRule = {
  name: "Avinya Engineers Pvt. Ltd.",
  marks: [/avinya\s+engineers/i, new RegExp(`(?<![A-Z0-9])AEPL${SLASH}\\d{2}\\s*-\\s*\\d{2}${SLASH}\\d`, "i")],
  number: yearNumber("AEPL"),
  date: (lines, number) => dateAfterLabel(lines, /\bdated\b/i) ?? dateBeside(lines, number),
  rows: tallyRows,
  service: /\b(?:rms|credits?|subscription|licen[cs]e|renewal|recharge|amc|annual\s+maintenance|service\s+charges?)\b/i,
};

/* -------------------------------------------------------------- Glorious */

/**
 * Glorious Electronics: a Zoho invoice. "1 NB10W-TW01B-V1 85389000 Omron 9 18,500.00 1,66,500.00",
 * then "SKU : 023808" and the unit on the line below. The column after HSN is the maker's brand.
 */
const ZOHO_TAIL = new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*(?:(${UNIT})\\s+)?([\\d,]+\\.\\d{2})\\s+([\\d,]+\\.\\d{2})\\s*$`, "i");

const glorious: SupplierRule = {
  name: "Glorious Electronics",
  marks: [new RegExp(`gl${O}ri${O}us\\s+electr${O}nics`, "i"), new RegExp(`(?<![A-Z0-9])GE${SLASH}\\d{2}\\s*-\\s*\\d{2}${SLASH}\\d{4}`, "i")],
  number: yearNumber("GE"),
  date: (lines) => dateAfterLabel(lines, /\binvoice\s+date\b/i),
  rows(lines) {
    const rows: RuleLine[] = [];
    for (const line of tableLines(lines)) {
      if (/\bsku\b/i.test(line)) continue;
      const tail = ZOHO_TAIL.exec(line);
      if (!tail || !/^\W*\d{1,3}\s/.test(line)) continue;
      const words = line.slice(0, tail.index).replace(/^\W*\d{1,3}\s+/, "").trim().split(/\s+/);
      const hsn = words.findIndex(isHsn);
      const item = hsn < 0 ? words : words.slice(0, hsn);
      const brand = hsn < 0 ? [] : words.slice(hsn + 1);
      const code = item.find(isCode) ?? "";
      const description = [...item.filter((w) => w !== code), ...brand].join(" ");
      rows.push({ productCode: code, description, orderedQty: roundQty(num(tail[1]!)), unit: tail[2] ? normaliseUnit(tail[2]) : UNIT_WORD });
    }
    return rows;
  },
};

/* ------------------------------------------------------------------ DICS */

/**
 * Digital Instruments & Control Systems: the invoice number is a plain serial under "Invoice No."
 * with the date beside it ("261814569 16/12/2026"). The "LL/2026-27/..." beside it is our own
 * sales order. Rows put the code on one line, then HSN, GST %, quantity and unit, then the
 * description.
 */
const DICS_FIGURES = new RegExp(`(?:^|\\s)(\\S{6,9})\\s+\\d{1,2}\\.\\d{2}\\s+(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT})?\\b`, "i");

const dics: SupplierRule = {
  name: "Digital Instruments & Control Systems",
  marks: [new RegExp(`digital\\s+instruments\\s*(?:&|and)\\s*c${O}ntr${O}l`, "i"), new RegExp(`dicsgl${O}bal`, "i")],
  number(text) {
    const lines = text.split("\n");
    const at = lines.findIndex((l) => /\binv[o0]ice\s*n[o0]\b/i.test(l));
    if (at < 0) return "";
    for (const line of lines.slice(at, at + 4)) {
      const m = /(?<![\d/A-Z-])(\d{6,12})\s+\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.exec(line);
      if (m) return m[1]!;
    }
    return "";
  },
  date: dateBeside,
  rows(lines) {
    const table = tableLines(lines);
    const rows: RuleLine[] = [];
    table.forEach((line, i) => {
      const start = /^\W*\d{1,3}\s+([A-Z0-9][A-Z0-9\-/.]*[A-Z0-9])(.*)$/i.exec(line);
      if (!start || !isCode(start[1]!)) return;
      // The figures are on the row line in a photo, and on the line below in the PDF.
      const figures = DICS_FIGURES.exec(start[2]!) ?? DICS_FIGURES.exec(table[i + 1] ?? "");
      const after = table.slice(i + 1, i + 4).find((l) => /[A-Za-z]{4}/.test(l) && !DICS_FIGURES.test(l) && !/^\W*\d{1,3}\s/.test(l));
      rows.push({
        productCode: start[1]!,
        description: after?.trim() ?? "",
        orderedQty: figures ? roundQty(num(figures[2]!)) : null,
        unit: figures?.[3] ? normaliseUnit(figures[3]) : UNIT_WORD,
      });
    });
    return rows;
  },
};

export const SUPPLIER_RULES: readonly SupplierRule[] = [autonics, omron, avinya, glorious, dics];

/**
 * The rule for the supplier who sent this invoice. Another supplier's name can appear further down
 * (a brand in a row, a maker in a description), so the mark printed first wins.
 */
export function ruleFor(text: string): SupplierRule | null {
  let best: { rule: SupplierRule; at: number } | null = null;
  for (const rule of SUPPLIER_RULES) {
    for (const mark of rule.marks) {
      const m = mark.exec(text);
      if (m && (!best || m.index < best.at)) best = { rule, at: m.index };
    }
  }
  return best?.rule ?? null;
}
