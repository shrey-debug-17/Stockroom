import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatDay } from "../../client/src/rules/dates";
import { parseLabel } from "../../client/src/rules/labels";
import { compareLine, groupLines, looseCode } from "../../client/src/rules/lines";
import { normaliseUnit, roundQty, suggestTotal } from "../../client/src/rules/quantity";
import { monogram } from "../../client/src/rules/supplier";

/**
 * The phone keeps TypeScript copies of a few rules, to show a match or a total while the receiver
 * types and to read a label before it is sent. The server decides with the Python rules. Both
 * are held to the same recorded answers (backend/tests/golden, also replayed by test_golden.py),
 * so the phone never shows something the server then disagrees with.
 */
const GOLDEN = path.resolve(__dirname, "../../backend/tests/golden");
const PHONE: Record<string, (...args: never[]) => unknown> = {
  parseLabel, looseCode, compareLine, groupLines, suggestTotal, roundQty, formatDay, monogram, normaliseUnit,
};

describe("the phone and the server give the same answers", () => {
  it("has recorded answers for every rule the phone keeps", () => {
    const files = readdirSync(GOLDEN).map((f) => f.replace(/\.jsonl$/, ""));
    for (const name of Object.keys(PHONE)) expect(files).toContain(name);
  });
  for (const [name, rule] of Object.entries(PHONE)) {
    it(name, () => {
      const cases = readFileSync(path.join(GOLDEN, `${name}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: never[]; result: unknown });
      for (const { args, result } of cases) expect(JSON.parse(JSON.stringify(rule(...args)))).toEqual(result);
    });
  }
});
