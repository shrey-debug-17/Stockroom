/** Dates on invoices are calendar days, so they are stored as plain `YYYY-MM-DD` strings. */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function iso(year: number, month: number, day: number): string | null {
  if (year < 100) year += 2000;
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function isIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m !== null && iso(+m[1]!, +m[2]!, +m[3]!) === value;
}

export interface FoundDate {
  iso: string;
  index: number;
  length: number;
}

/**
 * Finds every date in a piece of text. Numeric dates are read day first (the Indian
 * convention) and only swapped when day-first is impossible, e.g. 12/25/2026.
 */
export function findDates(text: string): FoundDate[] {
  const found: FoundDate[] = [];
  const add = (m: RegExpExecArray, value: string | null) => {
    if (!value) return;
    const overlaps = found.some((f) => m.index < f.index + f.length && f.index < m.index + m[0].length);
    if (!overlaps) found.push({ iso: value, index: m.index, length: m[0].length });
  };
  const scan = (pattern: RegExp, read: (m: RegExpExecArray) => string | null) => {
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) add(m, read(m));
  };
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  const names = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";

  scan(/(?<![\d/-])(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?![\d/-])/g, (m) => iso(+m[1]!, +m[2]!, +m[3]!));
  scan(/(?<![\d/-])(\d{1,2})\s?([-/.])\s?(\d{1,2})\s?\2\s?(\d{4}|\d{2})(?![\d/-])/g, (m) => {
    const [a, b, y] = [+m[1]!, +m[3]!, +m[4]!];
    return iso(y, b, a) ?? iso(y, a, b);
  });
  scan(new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-/.]*${names}[\\s\\-/.,']*(\\d{4}|\\d{2})(?!\\d)`, "gi"), (m) =>
    iso(+m[3]!, month(m[2]!), +m[1]!),
  );
  scan(new RegExp(`\\b${names}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d)`, "gi"), (m) =>
    iso(+m[3]!, month(m[1]!), +m[2]!),
  );
  return found.sort((a, b) => a.index - b.index);
}

/** `2026-12-14` to `14-12-2026`, the way it is printed on the paperwork. */
export function formatDay(value: string | null): string {
  const m = value && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
}
