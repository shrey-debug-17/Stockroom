import { findDates } from "./dates";
import { normaliseUnit } from "./quantity";
import { looseCode } from "./reconcile";

/** Reads a photographed carton or product label into editable suggestions. */
export interface LabelSuggestion {
  productCode: string;
  productName: string;
  manufacturer: string;
  batchCode: string;
  /** Printed quantity, read as units in one box. Null when nothing readable is printed. */
  printed: { quantity: number; unit: string | null } | null;
}

const UNIT = "units?|ea(?:ch)?|n[o0]s|pcs|pce?|pieces?|sets?|pairs?|rolls?|mtrs?|kgs?";
const VALUE = "[:.#\\-\\s]*";

// A code can be a short prefix and a number with a space between, as on importer stickers
// ("Code : E2B 2076A").
const CODE_LABEL = new RegExp(
  `\\b(?:model|type|part|item|product|cat(?:alogue|alog)?|order|art(?:icle)?|material|p\\/n|sku|code)\\b\\.?\\s*(?:n[o0]|number|code|name)?\\b${VALUE}((?:[A-Z0-9]{2,3} (?=\\d))?[A-Z0-9][A-Z0-9\\-/.+]*[A-Z0-9])`,
  "i",
);
const BATCH_LABEL = new RegExp(`\\b(?:batch|lot|b\\.?\\s?n[o0])\\b\\.?\\s*(?:n[o0]|number|code)?\\b${VALUE}([A-Z0-9][A-Z0-9\\-/]*[A-Z0-9])`, "i");
// "Name of the product : PROXIMITY SENSOR", printed on importer stickers. A photo often loses
// the start of the line, so "the product :" is enough.
const PRODUCT_NAME_LABEL = /\b(?:name\s+of\s+(?:the\s+)?)?(?:product|goods|commodity)(?:\s+name)?\s*[:\-]\s*(.{3,})$/i;
// Not "Name and address of importer", which every importer sticker carries.
const NAME_LABEL = /\b(?:description|desc|name(?!\s+(?:and|&)\s+address))\b[:.\-\s]*(.{3,})$/i;
const MAKER_LABEL = /\b(?:mfg\.?\s*by|manufactured\s*by|manufacturer|maker|brand|make)\b[:.\-\s]*(.{2,})$/i;
const QTY_LABEL = new RegExp(`\\b(?:q'?\\s?ty|quantity|contents?|pack(?:ing)?\\s*(?:qty|size)?|net\\s*qty)\\b${VALUE}(\\d{1,6}(?:\\.\\d+)?)\\s*(${UNIT})?\\b`, "i");
const QTY_UNIT = new RegExp(`(?<![\\w.\\-/])(\\d{1,6}(?:\\.\\d+)?)\\s*(${UNIT})\\b`, "i");

function isCode(token: string): boolean {
  return (
    token.length >= 4 &&
    /[A-Z]/i.test(token) &&
    /\d/.test(token) &&
    findDates(token).length === 0 &&
    !/^\d+(?:\.\d+)?(?:v|vdc|vac|a|ma|w|hz|mm|cm|m|kg|g|ml|ea|pcs|nos|units?)$/i.test(token)
  );
}

export function parseLabel(text: string): LabelSuggestion {
  const lines = text
    .replace(/[‐‑‒–—]/g, "-")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => /[A-Za-z0-9]{2}/.test(l));
  const first = (pattern: RegExp) => lines.map((l) => pattern.exec(l)).find(Boolean) ?? null;

  const batchCode = lines
    .map((l) => BATCH_LABEL.exec(l)?.[1] ?? "")
    .find((v) => /\d/.test(v)) ?? "";

  // A sticker can carry the seller's item code and the maker's model number. The model number,
  // usually hyphenated, is the one invoices from any seller share.
  const labelled = lines.map((l) => CODE_LABEL.exec(l)?.[1] ?? "").filter((t) => /\d/.test(t) && t.length >= 3 && t !== batchCode);
  const labelledCode = labelled.find((t) => t.includes("-")) ?? labelled[0];
  const looseCodes = lines
    .filter((l) => !BATCH_LABEL.test(l))
    .flatMap((l) => l.match(/[A-Z0-9][A-Z0-9\-/.+]*[A-Z0-9]/gi) ?? [])
    .filter((t) => isCode(t) && t !== batchCode);
  // A hyphenated token is more likely to be the model number than a plain serial. A photo of a
  // stack shows the same label many times, so the reading that agrees with most of them wins.
  const hyphenated = looseCodes.filter((t) => t.includes("-"));
  const productCode = labelledCode ?? mostCommon(hyphenated.length > 0 ? hyphenated : looseCodes, looseCode) ?? "";

  const qty = first(QTY_LABEL) ?? first(QTY_UNIT);
  const quantity = qty ? Number(qty[1]) : 0;

  const manufacturer = trimEnds(first(MAKER_LABEL)?.[1] ?? "");
  const named = (pattern: RegExp) => mostCommon(lines.flatMap((l) => pattern.exec(l)?.[1] ?? []).map(trimEnds), (s) => s.toUpperCase()) ?? "";
  const productName =
    withoutRepeat(trimEnds(named(PRODUCT_NAME_LABEL) || named(NAME_LABEL))) ||
    trimEnds(
      lines.find(
        (l) =>
          /[A-Za-z]{3,}.*[\s-][A-Za-z(]{2,}/.test(l) &&
          !/\d{3,}|:|@|www|\bmade in\b|\b(?:qty|quantity|batch|lot|model|mfg|date|barcode|limited|ltd)\b/i.test(l) &&
          !ADDRESS.test(l) &&
          !(productCode && l.includes(productCode)),
      ) ?? "",
    );

  return {
    productCode: productCode.toUpperCase(),
    productName,
    manufacturer,
    batchCode,
    printed: quantity > 0 ? { quantity, unit: qty![2] ? normaliseUnit(qty![2]) : null } : null,
  };
}

/** Address lines on importer and maker stickers, which are never a product name. */
const ADDRESS =
  /\b(?:plot|sector|floor|block|tower|road|street|nagar|estate|complex|industrial|vihar|district|importer|packer|marketed|address|consumer|complaints?|grievance|telephone|phone|email)\b|\bn[o0]\.?\s*\d/i;

/** "PROXIMITY SENSOR(PROXIMITY SENSOR)", as some stickers print a name, becomes one name. */
function withoutRepeat(name: string): string {
  return /^(.+?)\s*\(\s*\1\s*\)$/i.exec(name)?.[1] ?? name;
}

/** The value seen most often, compared by `key`; the first one seen wins a tie. */
function mostCommon(values: string[], key: (value: string) => string): string | undefined {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(key(v), (counts.get(key(v)) ?? 0) + 1);
  let best: string | undefined;
  for (const v of values) if (best === undefined || counts.get(key(v))! > counts.get(key(best))!) best = v;
  return best;
}

function trimEnds(value: string): string {
  return value.replace(/^[^A-Za-z0-9(]+|[^A-Za-z0-9).]+$/g, "");
}
