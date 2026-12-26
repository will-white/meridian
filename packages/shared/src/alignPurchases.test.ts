import { describe, expect, it } from "vitest";
import { alignPurchases, type AlignItem, type AlignRow } from "./alignPurchases.js";

/** A history's rows against a bank's, by hand: which day of the bank is which day of the history. */
describe("alignPurchases", () => {
  const rows = (days: string[], cents = -400n, words = "Coffee"): AlignRow[] => days.map((d) => ({ id: `h${d}/${cents}`, date: `2026-10-${d}`, amountCents: cents, description: words }));
  const items = (days: string[], cents = -400n, words = "SQ *CRNR 11"): AlignItem[] => days.map((d) => ({ externalId: `b${d}/${cents}`, date: `2026-10-${d}`, amountCents: cents, description: words, postedDate: null }));
  const align = (r: AlignRow[], i: AlignItem[], end: string, from: string, to: string) =>
    [...alignPurchases(r, i, { maxDays: 5, end: `2026-10-${end}`, listed: { from: `2026-10-${from}`, to: `2026-10-${to}` } })].map(([b, h]) => `${h.slice(1, 3)}>${b.slice(1, 3)}`).sort();

  it("a coffee every day that posts a day later is shifted as a whole, not left over at the end", () => {
    // Bought on the 5th to the 9th, posted on the 6th to the 10th. The nearest day would pair 06>06 to 09>09 and leave the 5th and the bank's 10th.
    expect(align(rows(["05", "06", "07", "08", "09"]), items(["06", "07", "08", "09", "10"]), "09", "04", "20")).toEqual(["05>06", "06>07", "07>08", "08>09", "09>10"]);
  });

  it("a coffee bought after the history's end is a new one", () => {
    // Every day posts at once; the 10th and the 11th are after the end (the 9th).
    expect(align(rows(["07", "08", "09"]), items(["07", "08", "09", "10", "11"]), "09", "05", "20")).toEqual(["07>07", "08>08", "09>09"]);
  });

  it("rows before the bank's list are nobody's", () => {
    // The list begins on the 7th; the coffees of the 1st and 2nd are more than five days earlier or have nothing near.
    expect(align(rows(["01", "07", "08"]), items(["07", "08"]), "09", "07", "20")).toEqual(["07>07", "08>08"]);
  });

  it("the bank's posting day counts when it is the nearer one, and nothing is paired beyond the days", () => {
    const late = items(["01"]).map((i) => ({ ...i, postedDate: "2026-10-08" }));
    expect(align(rows(["08"]), late, "09", "01", "20")).toEqual(["08>01"]);
    expect(align(rows(["01"]), items(["07"]), "09", "01", "20")).toEqual([]);
  });

  it("two shops with one price are matched by their texts first", () => {
    // Both 10.00: the noodles of the 8th posted on the 9th, the pharmacy's of the 9th on the 8th (dated by the bank).
    const r = [...rows(["08"], -1000n, "Noodle bar"), ...rows(["09"], -1000n, "Pharmacy plus")];
    const i = [...items(["09"], -1000n, "NOODLE BAR 12"), ...items(["08"], -1000n, "PHARMACY PLUS 4")];
    expect(align(r, i, "09", "05", "20")).toEqual(["08>09", "09>08"]);
  });

  it("each row and each item is used once, and other amounts are not looked at", () => {
    expect(align(rows(["08", "08"]).map((r, n) => ({ ...r, id: `h08${n}` })), items(["08"]), "09", "05", "20")).toHaveLength(1);
    expect(align(rows(["08"]), items(["08"], -401n), "09", "05", "20")).toEqual([]);
  });
});
