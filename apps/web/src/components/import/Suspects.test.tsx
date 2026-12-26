import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Suspects } from "./Suspects.js";

/** Phase 6 review, OFX-5 and OFX-6: a row left out is named, with the way to import it anyway. */
describe("the rows probably in the ledger already", () => {
  const row = (rowIndex: number, amountCents = "-3000") => ({ rowIndex, date: "2026-10-02", amountCents, description: `MART ${rowIndex}`, ledger: { id: "x", date: "2026-10-03", amountCents: "-3000", description: "GROCERY" } });
  const html = (count: number, of: ReturnType<typeof row>[]) => renderToStaticMarkup(<Suspects count={count} of={of} why="under another day" checked={false} onChange={() => {}} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  it("says nothing without any, names each, and counts those it does not list", () => {
    expect(html(0, [])).toBe("");
    expect(html(1, [row(0)])).toBe("1 row is probably in the ledger already, under another day. It is left out. 10/02/26 · MART 0 · -$30.00: the ledger has 10/03/26 · GROCERY import it as well");
    const many = html(25, Array.from({ length: 25 }, (_, i) => row(i, "-3600")));
    expect(many).toContain("the ledger has 10/03/26 · GROCERY · -$30.00");
    expect(many).toContain("and 5 more import them as well");
  });
});
