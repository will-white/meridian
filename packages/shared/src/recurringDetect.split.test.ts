import { describe, expect, it } from "vitest";
import type { IsoDate } from "./dates.js";
import { detectRecurring, type ChargeLike, type Detection } from "./recurringDetect.js";

/**
 * Several series of one payee (docs/improvements.md, app lane): told apart by day of month, price
 * and cadence. The expected values are worked out by hand in the comments.
 */

const TODAY: IsoDate = "2026-10-12";
const MONTHS = ["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09"];

/** One charge a month on `day`; `cents` is the one price, or a price per month. */
function monthly(prefix: string, day: string, cents: bigint | readonly bigint[], months: readonly string[] = MONTHS, accountId = "card"): ChargeLike[] {
  return months.map((m, i) => ({ id: `${prefix}-${m}`, accountId, date: `${m}-${day}`, amountCents: typeof cents === "bigint" ? cents : cents[i]! }));
}
const group = (...lists: ChargeLike[][]): ChargeLike[] => lists.flat().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
const brief = (d: Detection) => ({
  cadence: d.schedule.cadence,
  days: [d.schedule.anchorDay, ...(d.schedule.anchorDay2 ? [d.schedule.anchorDay2] : [])],
  cents: d.expectedCents,
  charges: d.chargeCount,
  next: d.nextDueDate,
});
const detect = (charges: ChargeLike[], today = TODAY) => detectRecurring(charges, today).map(brief);

describe("two monthly subscriptions half a month apart", () => {
  it("10.99 on the 5th and 12.99 on the 20th are two monthly items, not one of 12.99 twice a month", () => {
    // Twice monthly on (5, 20) fits all twelve charges. The neighbours of different days differ by
    // 2.00 eleven times (a gap is 0.25 here: 1% of 10.99 is less); within each day nothing changes.
    // The next one is a month after the last charge, September 5: October 5 is still awaited.
    expect(detect(group(monthly("a", "05", -1099n), monthly("b", "20", -1299n)))).toEqual([
      { cadence: "monthly", days: [5], cents: -1099n, charges: 6, next: "2026-10-05" },
      { cadence: "monthly", days: [20], cents: -1299n, charges: 6, next: "2026-10-20" },
    ]);
  });

  it("prices half a dollar apart, which count as one fixed amount (within 1.00), are told apart too", () => {
    // 10.99 and 11.49: the gap 0.50 is above 0.25.
    expect(detect(group(monthly("a", "05", -1099n), monthly("b", "20", -1149n))).map((d) => [d.days, d.cents])).toEqual([
      [[5], -1099n],
      [[20], -1149n],
    ]);
  });

  it("a price rise in each of them stays in its own item, at the new price", () => {
    // a: 10.99 ×4, 11.99 ×2. b: 13.99 ×5, 14.99. Neighbours differ by 3.00 eight times (April to
    // July 20, and September) and by 2.00 three times: the median is 3.00. Within the days: 8 steps of 0
    // and two of 1.00, above a quarter of 3.00: 2 changes in 10 steps, at most a quarter.
    const a = monthly("a", "05", [-1099n, -1099n, -1099n, -1099n, -1199n, -1199n]);
    const b = monthly("b", "20", [-1399n, -1399n, -1399n, -1399n, -1399n, -1499n]);
    expect(detect(group(a, b)).map((d) => [d.days, d.cents, d.charges])).toEqual([
      [[5], -1199n, 6],
      [[20], -1499n, 6],
    ]);
  });

  it("one that was cancelled four months ago leaves the other as one monthly item", () => {
    // b's last charge is June 20, 114 days ago: over two periods (62), so it is not proposed.
    expect(detect(group(monthly("a", "05", -1099n), monthly("b", "20", -1299n, MONTHS.slice(0, 3))))).toMatchObject([{ cadence: "monthly", days: [5], cents: -1099n, charges: 6 }]);
  });

  it("the same price on two cards is two subscriptions", () => {
    expect(detect(group(monthly("a", "05", -1199n), monthly("b", "20", -1199n, MONTHS, "other card"))).map((d) => [d.days, d.charges])).toEqual([
      [[5], 6],
      [[20], 6],
    ]);
  });

  it("with two charges each it is too soon to say, and nothing is proposed; the third shows the first of them", () => {
    const a = (n: number) => monthly("a", "05", -1099n, MONTHS.slice(6 - n));
    const b = (n: number) => monthly("b", "20", -1299n, MONTHS.slice(6 - n));
    expect(detect(group(a(2), b(2)), "2026-09-25")).toEqual([]);
    expect(detect(group(a(2), b(2), [{ id: "a-oct", accountId: "card", date: "2026-10-05", amountCents: -1099n }]))).toMatchObject([{ cadence: "monthly", days: [5], cents: -1099n, charges: 3 }]);
  });
});

describe("what stays one twice-monthly item", () => {
  it("pay on the 1st and 15th, also with a deduction in every second paycheck and a raise", () => {
    // 2,450.00 and 2,312.40 alternate, then 2,550.00 and 2,412.40: money in is never taken apart.
    const first = monthly("p", "01", [245000n, 245000n, 245000n, 255000n, 255000n, 255000n]);
    const second = monthly("q", "15", [231240n, 231240n, 231240n, 241240n, 241240n, 241240n]);
    expect(detect(group(first, second))).toMatchObject([{ cadence: "twice_monthly", days: [1, 15], charges: 12 }]);
  });

  it("a bill at one price twice a month, through a price rise", () => {
    // 400.00 to July 1, 420.00 from July 15: neighbours differ once in eleven, so the median is 0.
    const first = monthly("p", "01", [-40000n, -40000n, -40000n, -40000n, -42000n, -42000n]);
    const second = monthly("q", "15", [-40000n, -40000n, -40000n, -42000n, -42000n, -42000n]);
    expect(detect(group(first, second))).toMatchObject([{ cadence: "twice_monthly", days: [1, 15], cents: -42000n, charges: 12 }]);
  });

  it("a payment split into halves with an odd cent", () => {
    // 500.01 and 500.00: 0.01 is no price gap (1% of 500.00 is 5.00).
    expect(detect(group(monthly("p", "01", -50001n), monthly("q", "15", -50000n)))).toMatchObject([{ cadence: "twice_monthly", charges: 12 }]);
  });

  it("a bill whose amount varies", () => {
    // In time order 60 69 64 67 61 71 72 66 68 71 62 73: neighbours differ by 9 5 3 6 10 1 6 2 3 9 11,
    // median 6, a quarter of it 1.50. Within the 1st 4 3 11 4 6, within the 15th 2 4 5 5 2: ten changes in ten.
    const first = monthly("p", "01", [-6000n, -6400n, -6100n, -7200n, -6800n, -6200n]);
    const second = monthly("q", "15", [-6900n, -6700n, -7100n, -6600n, -7100n, -7300n]);
    expect(detect(group(first, second))).toMatchObject([{ cadence: "twice_monthly", days: [1, 15], charges: 12 }]);
  });
});

describe("subscriptions on days close together", () => {
  it("10.99 on the 5th and 11.99 on the 8th: no schedule fits both, each price is a series", () => {
    // Monthly leaves every second charge over: 5 hits in 11 steps, below 60%. 11.99 is within 15% of 10.99, one cluster.
    expect(detect(group(monthly("a", "05", -1099n), monthly("b", "08", -1199n)))).toMatchObject([
      { cadence: "monthly", days: [5], cents: -1099n, charges: 6 },
      { cadence: "monthly", days: [8], cents: -1199n, charges: 6 },
    ]);
  });

  it("a price rise joins the series whose day it keeps", () => {
    // a goes from 10.99 to 11.49 in August. 11.49 begins after 10.99 ends (July 5) and carries it on, all six on the 5th.
    const a = monthly("a", "05", [-1099n, -1099n, -1099n, -1099n, -1149n, -1149n]);
    expect(detect(group(a, monthly("b", "08", -1199n)))).toMatchObject([
      { days: [5], cents: -1149n, charges: 6 },
      { days: [8], cents: -1199n, charges: 6 },
    ]);
  });

  it("a bill that moves by a few days and changes its price is still one", () => {
    const dates = ["2026-04-05", "2026-05-07", "2026-06-04", "2026-07-06", "2026-08-03", "2026-09-08"];
    const cents = [-1099n, -1099n, -1099n, -1199n, -1199n, -1199n];
    // Sorted days 3, 4, 5, 6, 7, 8: the upper median is 6, every charge within 4 days of it.
    expect(detect(dates.map((date, i) => ({ id: `m${i}`, accountId: "card", date, amountCents: cents[i]! })))).toMatchObject([{ cadence: "monthly", days: [6], cents: -1199n, charges: 6 }]);
  });
});

describe("another cadence beside a monthly subscription", () => {
  const YEAR = ["2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", ...MONTHS];

  it("a quarterly charge at a close price is its own item", () => {
    // Monthly on the 5th has all twelve; the 20ths of October, January, April and July are left over: every third month.
    const quarterly = monthly("q", "20", -1299n, ["2025-10", "2026-01", "2026-04", "2026-07"]);
    expect(detect(group(monthly("a", "05", -1099n, YEAR), quarterly))).toMatchObject([
      { cadence: "monthly", days: [5], cents: -1099n, charges: 12 },
      { cadence: "quarterly", days: [20], cents: -1299n, charges: 4, next: "2026-10-20" },
    ]);
  });

  it("a second subscription begun lately shows from its third charge", () => {
    const b = (n: number) => monthly("b", "20", -1299n, MONTHS.slice(6 - n));
    expect(detect(group(monthly("a", "05", -1099n, YEAR), b(2)))).toHaveLength(1);
    expect(detect(group(monthly("a", "05", -1099n, YEAR), b(3)))).toMatchObject([
      { days: [5], charges: 12 },
      { days: [20], cents: -1299n, charges: 3, next: "2026-10-20" },
    ]);
  });

  it("purchases beside a subscription are not series, and its own charges are not proposed twice", () => {
    const shop: ChargeLike[] = [
      { id: "s1", accountId: "card", date: "2026-05-04", amountCents: -2310n },
      { id: "s2", accountId: "card", date: "2026-06-22", amountCents: -1875n },
      { id: "s3", accountId: "card", date: "2026-08-14", amountCents: -2099n },
    ];
    // May 4 takes May's place, and May 5 is left over at the item's own price. June 22 is nearer to July 5
    // (13 days) than to June 5 (17): a miss that uses July up. Eleven of the twelve months are linked.
    expect(detect(group(monthly("a", "05", -1499n, YEAR), shop))).toMatchObject([{ cadence: "monthly", days: [5], cents: -1499n, charges: 11 }]);
  });
});
