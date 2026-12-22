/**
 * A product's page. The router decodes an address once by itself, so a "%" that is part of a name
 * ("IPA 99%") is encoded twice; otherwise the page would be asked for a product that doesn't exist.
 */
export const productPath = (key: string) => `/stock/${encodeURIComponent(key).replaceAll("%25", "%2525")}`;

/** The product's key back from the address. An address typed wrong gives a "not found", not a blank page. */
export function productKeyOf(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
