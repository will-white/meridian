import { describe, expect, it } from "vitest";
import { alignPurchases, type AlignItem, type AlignRow } from "./alignPurchases.js";

/** A history's rows against a bank's, by hand: which day of the bank is which day of the history. */
describe("alignPurchases", () => {
  const rows = (days: string[], cents = -400n, words = "Coffee"): AlignRow[] => days.map((d) => ({ id: `h${d}/${cents}`, date: `2026-10-${d}`, amountCents: cents, description: words }));
  const items = (days: string[], cents = -400n, words = "SQ *CRNR 11"): AlignItem[] => days.map((d) => ({ externalId: `b${d}/${cents}`, date: `2026-10-${d}`, amountCents: cents, description: words, postedDate: null }));
  const align = (r: AlignRow[], i: AlignItem[], end: string, from: string, to: string) =>
    [...alignPurchases(r, i, { maxDays: 5, end: `2026-10-${end}`, listed: { from: `2026-10-${from}`, to: `2026-10-${to}` } })].map(([b, { rowId: h }]) => `${h.slice(1, 3)}>${b.slice(1, 3)}`).sort();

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

  /** The pairs as before, with a question mark where the pair is unsure. */
  const told = (r: AlignRow[], i: AlignItem[], end: string, from: string, to: string) =>
    [...alignPurchases(r, i, { maxDays: 5, end: `2026-10-${end}`, listed: { from: `2026-10-${from}`, to: `2026-10-${to}` } })].map(([b, { rowId, sure }]) => `${rowId}>${b}${sure ? "" : "?"}`).sort();
  const words = (r: AlignRow[]) => r.map((x) => ({ ...x, description: "CORNER COFFEE" }));
  const theirs = (i: AlignItem[]) => i.map((x) => ({ ...x, description: "CORNER COFFEE" }));

  it("a coffee the bank does not have leaves the one after the end in doubt, never paired for certain", () => {
    // The 7th was paid in cash. The bank's 11th is the history's 10th if the bank posts a day later, and a new one if it posts on the day.
    // By hand: five of the history and the 11th's, or five in all. Four days (07>08 to 10>11) or one row left over (0.01) and four on the day.
    const day = ["06", "07", "08", "09", "10"];
    const bank = ["06", "08", "09", "10", "11"];
    expect(told(words(rows(day)), theirs(items(bank)), "10", "06", "11").filter((p) => p.includes("b11") && !p.endsWith("?"))).toEqual([]);
    // Six other amounts, each met once and posted on the day, decide it: the 11th is new and the 7th has no bank row.
    const once = day.concat("05").map((d, n) => [rows([d], BigInt(-500 - n), "Shop"), items([d], BigInt(-500 - n), "SHOP")] as const);
    const all = told([...words(rows(day)), ...once.flatMap(([r]) => r)], [...theirs(items(bank)), ...once.flatMap(([, i]) => i)], "10", "05", "11");
    expect(all.filter((p) => p.includes("/-400"))).toEqual(["h06/-400>b06/-400", "h08/-400>b08/-400", "h09/-400>b09/-400", "h10/-400>b10/-400"]);
  });

  it("two shops that share a word are not swapped, on one day or a day later", () => {
    const books = (d: string, id = "x") => ({ ...items([d], -1000n, "AMAZON BOOKS")[0]!, externalId: id });
    const fresh = (d: string, id = "y") => ({ ...items([d], -1000n, "AMAZON FRESH")[0]!, externalId: id });
    const r = (a: string, b: string) => [{ ...rows([a], -1000n, "AMAZON BOOKS")[0]!, id: "books" }, { ...rows([b], -1000n, "AMAZON FRESH")[0]!, id: "fresh" }];
    expect(told(r("05", "05"), [books("05"), fresh("05")], "10", "01", "12")).toEqual(["books>x", "fresh>y"]);
    expect(told(r("05", "05"), [books("05", "z"), fresh("05")], "10", "01", "12")).toEqual(["books>z", "fresh>y"]);
    // Books of the 5th posted on the 7th, fresh of the 6th on the 6th.
    expect(told(r("05", "06"), [books("07"), fresh("06")], "10", "01", "12")).toEqual(["books>x", "fresh>y"]);
  });

  it("a row that needs a common text leaves the bank's row to the other one", () => {
    const lunch = { ...rows(["06"], -1500n, "Lunch with Bob")[0]!, id: "lunch", needsText: true };
    const book = { ...rows(["05"], -1500n, "Book")[0]!, id: "book" };
    expect(told([lunch, book], items(["06"], -1500n, "PAGES AND CO"), "10", "01", "12")).toEqual(["book>b06/-1500"]);
    expect(told([lunch], items(["06"], -1500n, "PAGES AND CO"), "10", "01", "12")).toEqual([]);
    expect(told([lunch], items(["07"], -1500n, "BOB LUNCH BAR"), "10", "01", "12")).toEqual(["lunch>b07/-1500"]);
  });

  it("a row the bank listed as pending and lists no more has posted, so its posted form is not another purchase", () => {
    // Coffees of the 9th and the 10th (the end), the bank's of the 9th and the 11th: in doubt, but for a hold of the 10th that the bank dropped.
    const r = words(rows(["09", "10"]));
    const i = theirs(items(["09", "11"]));
    expect(told(r, i, "10", "05", "11").at(-1)).toMatch(/^h10.*b11.*\?$/);
    expect(told([r[0]!, { ...r[1]!, atBank: "posted" }], i, "10", "05", "11")).toEqual(["h09/-400>b09/-400", "h10/-400>b11/-400"]);
  });
});
