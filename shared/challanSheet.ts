import { isIsoDate } from "./dates";
import { looseCode } from "./reconcile";

/**
 * Reads the challan register finance keeps in Excel: one row per product sent out, with the
 * challan's date, number, company and status repeated (or left blank) on each of its rows.
 *
 * Quirks it handles, all seen in the real register:
 * - Columns are found by their headings, so their order and spelling ("MODAL NO") don't matter.
 * - A row with no quantity belongs with the row above it: a merged or left-out cell. When those
 *   rows are the same model, they are one line with several serial numbers.
 * - When one quantity covers different models, the lot column's counts ("19825M,6") split it.
 *   If they don't, the quantity is left unclear for a person to fix in the sheet.
 * - The part number in brackets after a model ("TT-IMRB-08024D1S-C (011709082)") is shown but
 *   not used to match products.
 */

export type Cell = string | number | Date | null | undefined;

export interface ChallanLine {
  /** The model folded for matching, look-alike characters made equal. */
  key: string;
  model: string;
  /** Units, or null when the sheet doesn't say clearly. */
  qty: number | null;
  serials: string[];
  /** Sheet rows the line came from, counted from 1. */
  rows: number[];
  note: string;
}

export interface ParsedChallan {
  number: string;
  /** YYYY-MM-DD. */
  date: string;
  company: string;
  status: string;
  statusKind: StatusKind;
  salesPerson: string;
  lines: ChallanLine[];
}

/**
 * "trial": the goods went out for a customer to try, on loan or to come back ("for trial",
 * "will get back"), so they still count in stock until the register says otherwise. "Returnable"
 * is not one: it means a sale that can come back if faulty.
 */
export type StatusKind = "billed" | "trial" | "returned" | "used" | "other" | "none";

export interface ParsedRegister {
  challans: ParsedChallan[];
  /** Rows that couldn't be read, in plain words. */
  problems: string[];
}

const HEADINGS = {
  date: /^(date|dt)\b/i,
  number: /challan/i,
  company: /company|party|customer|consignee|client/i,
  model: /mod[ae]l|particular|item|product|description/i,
  lot: /\blot\b|s\s*\/\s*n|serial/i,
  qty: /^\s*(qty|quantity|nos)\b/i,
  status: /status|remark/i,
  sales: /sales|team|person|executive/i,
};
type Column = keyof typeof HEADINGS;

const clean = (value: string) => value.replace(/\s+/g, " ").trim();

export function cellText(cell: Cell): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) return cell.toISOString().slice(0, 10);
  return clean(String(cell));
}

/** A date from a real date cell, an Excel day number, or text like 02-04-2026, 2/4/26 or 02.04.2026. */
export function sheetDate(cell: Cell): string | null {
  if (cell instanceof Date) return isNaN(cell.getTime()) ? null : cell.toISOString().slice(0, 10);
  if (typeof cell === "number") {
    if (cell < 20000 || cell > 80000) return null;
    return new Date(Date.UTC(1899, 11, 30) + Math.round(cell) * 86_400_000).toISOString().slice(0, 10);
  }
  const text = cellText(cell);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return isIsoDate(`${iso[1]}-${iso[2]}-${iso[3]}`) ? `${iso[1]}-${iso[2]}-${iso[3]}` : null;
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(text);
  if (!dmy) return null;
  const year = dmy[3]!.length === 2 ? `20${dmy[3]}` : dmy[3]!;
  const date = `${year}-${dmy[2]!.padStart(2, "0")}-${dmy[1]!.padStart(2, "0")}`;
  return isIsoDate(date) ? date : null;
}

function sheetQty(cell: Cell): number | null {
  if (typeof cell === "number") return cell > 0 ? cell : null;
  const match = /^\s*(\d+(?:\.\d+)?)/.exec(cellText(cell));
  const n = match ? Number(match[1]) : NaN;
  return n > 0 ? n : null;
}

/** Lots and serial numbers in one cell, with a count where one is written ("30725H,4 / 21725H,1"). */
export function lotsOf(text: string): { lot: string; qty: number | null }[] {
  return text
    .split(/\s*\/+\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const counted = /^(.*?)\s*[,:]\s*(\d{1,4})$/.exec(part);
      return counted && counted[1] ? { lot: counted[1], qty: Number(counted[2]) } : { lot: part, qty: null };
    });
}

/** The model folded for matching stock, leaving out a part number in brackets after it. */
export const modelKey = (model: string) => looseCode(model.replace(/\([^)]*\)/g, " "));

const TRIAL =
  /\btri[ae]l\b|\btrail\b|will\s+get\s+(it\s+)?back|get\s+(it\s+)?back|come\s+back|\bdemo\b|\btesting\b|\bfor\s+test\b|\bon\s+loan\b|\bloan\b|will\s+return|to\s+be\s+returned|\bsample\b|\b\d+\s*(nos?|pcs?|units?)?\s+(is|are)\s+(in|at|with)\s+\w|\b(lying|kept|placed)\s+(in|at|with)\b/i;

export function statusKind(status: string): StatusKind {
  if (!status) return "none";
  // Billed wins: a trial that was later billed has gone for good.
  if (/bill\s*(done|ed)|billed|invoice/i.test(status)) return "billed";
  if (TRIAL.test(status)) return "trial";
  if (/return(?!able)|\brts\b/i.test(status)) return "returned";
  if (/\bbom\b|panel/i.test(status)) return "used";
  return "other";
}

interface Row {
  n: number;
  model: string;
  key: string;
  lots: { lot: string; qty: number | null }[];
  qty: number | null;
}

/** `rows` are the sheet's rows in order, each with its row number. */
export function parseRegister(rows: { n: number; cells: Cell[] }[]): ParsedRegister {
  const problems: string[] = [];
  const headerAt = rows.slice(0, 20).findIndex((r) => r.cells.some((c) => HEADINGS.number.test(cellText(c))) && r.cells.some((c) => HEADINGS.qty.test(cellText(c))));
  if (headerAt < 0) return { challans: [], problems: ["No heading row was found. The sheet needs columns named like CHALLAN NO, DATE, MODEL NO and QTY."] };
  const header = rows[headerAt]!.cells.map(cellText);
  // Each heading is used once, the most telling first, so "CHALLAN DATE" can't be taken for the number.
  const col = {} as Record<Column, number>;
  const used = new Set<number>();
  for (const name of ["qty", "number", "date", "model", "lot", "company", "status", "sales"] as Column[]) {
    const pick = (test: (h: string) => boolean) => header.findIndex((h, i) => !used.has(i) && test(h));
    col[name] = name === "number" ? pick((h) => HEADINGS.number.test(h) && !/date/i.test(h)) : pick((h) => HEADINGS[name].test(h));
    if (name === "number" && col.number < 0) col.number = pick((h) => HEADINGS.number.test(h));
    if (col[name] >= 0) used.add(col[name]);
  }
  const missing = (["date", "number", "model", "qty"] as Column[]).filter((c) => col[c] < 0);
  if (missing.length) {
    const names = { date: "DATE", number: "CHALLAN NO", model: "MODEL NO", qty: "QTY" } as Record<Column, string>;
    return { challans: [], problems: [`The sheet has no ${missing.map((m) => names[m]).join(", ")} column.`] };
  }

  const at = (cells: Cell[], c: Column) => (col[c] >= 0 ? cells[col[c]] : null);
  const challans = new Map<string, ParsedChallan & { raw: Row[]; groups: Row[][] }>();
  let last = { number: "", date: "", company: "", status: "", sales: "", rawDate: null as Cell };
  for (const { n, cells } of rows.slice(headerAt + 1)) {
    const model = cellText(at(cells, "model"));
    const qty = sheetQty(at(cells, "qty"));
    const number = cellText(at(cells, "number"));
    if (!model && qty === null && !number) continue;
    // Blank cells under a challan's first row belong to that challan.
    const rawDate = at(cells, "date");
    const fresh = number !== "" && number !== last.number;
    const header = {
      number: number || last.number,
      date: cellText(rawDate) ? (sheetDate(rawDate) ?? "") : fresh ? "" : last.date,
      company: cellText(at(cells, "company")) || (fresh ? "" : last.company),
      status: cellText(at(cells, "status")) || (fresh ? "" : last.status),
      sales: cellText(at(cells, "sales")) || (fresh ? "" : last.sales),
      rawDate: cellText(rawDate) ? rawDate : last.rawDate,
    };
    last = header;
    if (!header.number) {
      problems.push(`Row ${n}: no challan number.`);
      continue;
    }
    if (!header.date) {
      problems.push(`Row ${n} (challan ${header.number}): the date "${cellText(header.rawDate)}" couldn't be read. Write it like 02-04-2026.`);
      continue;
    }
    if (!model) {
      problems.push(`Row ${n} (challan ${header.number}): the model is empty.`);
      continue;
    }
    const id = `${header.number.toUpperCase()}|${header.date}`;
    let challan = challans.get(id);
    if (!challan) {
      challan = {
        number: header.number,
        date: header.date,
        company: header.company,
        status: header.status,
        statusKind: statusKind(header.status),
        salesPerson: header.sales,
        lines: [],
        raw: [],
        groups: [],
      };
      challans.set(id, challan);
    }
    const row: Row = { n, model, key: modelKey(model) || looseCode(model), lots: lotsOf(cellText(at(cells, "lot"))), qty };
    challan.raw.push(row);
    const group = challan.groups.at(-1);
    if (qty === null && group) group.push(row);
    else challan.groups.push([row]);
  }

  const result: ParsedChallan[] = [];
  for (const { raw: _, groups, ...challan } of challans.values()) {
    const lines = new Map<string, ChallanLine>();
    const add = (row: Row, qty: number | null, note: string) => {
      const line = lines.get(row.key);
      const serials = row.lots.map((l) => l.lot);
      if (!line) return void lines.set(row.key, { key: row.key, model: row.model, qty, serials, rows: [row.n], note });
      line.qty = line.qty === null || qty === null ? null : line.qty + qty;
      line.serials = [...new Set([...line.serials, ...serials])];
      line.rows.push(row.n);
      line.note = [line.note, note].filter(Boolean).join(" ");
    };
    for (const group of groups) {
      const qty = group[0]!.qty;
      const models = [...new Set(group.map((r) => r.key))];
      if (models.length === 1) {
        add(group[0]!, qty, qty === null ? "No quantity is written for this model." : "");
        for (const row of group.slice(1)) add(row, 0, "");
        continue;
      }
      // One quantity for several models: split it by the counts in the lot column, if they add up.
      const counts = group.map((r) => (r.lots.length && r.lots.every((l) => l.qty !== null) ? r.lots.reduce((t, l) => t + l.qty!, 0) : null));
      if (qty !== null && counts.every((c) => c !== null) && counts.reduce((t, c) => t! + c!, 0) === qty) {
        group.forEach((row, i) => add(row, counts[i]!, ""));
        continue;
      }
      const names = [...new Set(group.map((r) => r.model))].join(", ");
      const note = qty === null ? "No quantity is written for this model." : `One quantity (${qty}) is written for ${names}. Write each model's quantity in the sheet.`;
      for (const row of group) add(row, null, note);
    }
    result.push({ ...challan, lines: [...lines.values()] });
  }
  return { challans: result, problems };
}

/** Rows of a CSV file. Handles quoted cells with commas, quotes and line breaks. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const body = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && body[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
