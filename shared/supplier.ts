/**
 * One supplier can be written many ways on its invoices ("Autonics Automation India Pvt. Ltd.",
 * "AUTONICS AUTOMATION INDIA PRIVATE LIMITED", or an OCR slip like "Automat ion"). The key folds
 * those together: letters and digits only, without the legal ending.
 */
const LEGAL_ENDING = /(privatelimited|pvtltd|pltd|ltd|limited|llp|inc|incorporated|corporation|corp|company|co|gmbh)+$/;

export function supplierKey(name: string): string {
  const folded = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const key = folded.replace(LEGAL_ENDING, "") || folded;
  return key.slice(0, 80) || "unknown";
}

/** Up to two letters for a company with no logo yet: "Autonics Automation" gives "AA". */
export function monogram(name: string): string {
  const words = name
    .replace(/\b(?:pvt|private|ltd|limited|llp|inc|the|and|&)\b\.?/gi, " ")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  return (words.length === 1 ? words[0]!.slice(0, 2) : words[0]![0]! + words[1]![0]!).toUpperCase();
}

/** "autonics.com" from "https://www.autonics.com/in/" or "autonics.com". Null when it isn't a web address. */
export function websiteDomain(input: string): string | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  let host: string;
  try {
    host = new URL(/^[a-z]+:\/\//.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, "");
  if (!/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(host)) return null;
  return host;
}
