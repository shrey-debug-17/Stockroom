/** Up to two letters for a company with no logo yet: "Autonics Automation" gives "AA". */
export function monogram(name: string): string {
  const words = name
    .replace(/\b(?:pvt|private|ltd|limited|llp|inc|the|and|&)\b\.?/gi, " ")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  return (words.length === 1 ? words[0]!.slice(0, 2) : words[0]![0]! + words[1]![0]!).toUpperCase();
}
