import { describe, expect, it } from "vitest";
import { chargesArePositive, guessBankCsv } from "./bankLayouts.js";
import { mapCsvRows, parseCsv } from "./csv.js";

/** Constructed samples: the layouts as published descriptions and open-source readers give them, with invented rows. */
const BOFA = `Description,,Summary Amt.
Beginning balance as of 06/01/2026,,"1,500.00"
Total credits,,"2,000.00"
Total debits,,"-1,084.50"
Ending balance as of 06/30/2026,,"2,415.50"

Date,Description,Amount,Running Bal.
06/01/2026,Beginning balance as of 06/01/2026,,"1,500.00"
06/02/2026,"RIVER MARKET 0601 PURCHASE","-84.50","1,415.50"
06/15/2026,"ACME WORKS PAYROLL","2,000.00","3,415.50"
06/28/2026,"MAPLE RENT","-1,000.00","2,415.50"
`;
const WELLS = `"06/02/2026","-84.50","*","","PURCHASE AUTHORIZED ON 06/01 RIVER MARKET"
"06/09/2026","-120.00","*","1041","CHECK # 1041"
"06/15/2026","2000.00","*","","ACME WORKS PAYROLL"
`;
const DISCOVER = `Trans. Date,Post Date,Description,Amount,Category
06/02/2026,06/03/2026,"RIVER MARKET",84.50,"Supermarkets"
06/05/2026,06/05/2026,"CORNER BOOKS",15.25,"Merchandise"
06/20/2026,06/20/2026,"INTERNET PAYMENT - THANK YOU",-99.75,"Payments and Credits"
`;
const AMEX = `Date,Description,Amount
06/02/2026,RIVER MARKET,84.50
06/05/2026,CORNER BOOKS,15.25
06/08/2026,CORNER BOOKS REFUND,-5.00
06/20/2026,AUTOPAY PAYMENT - THANK YOU,-94.75
`;

const read = async (csv: string, type?: Parameters<typeof guessBankCsv>[1]) => {
  const rows = parseCsv(csv);
  const guess = guessBankCsv(rows, type)!;
  const mapped = await mapCsvRows(rows, guess.mapping);
  return { guess, errors: mapped.errors, rows: mapped.rows.map((r) => [r.date, r.amountCents, r.description]) };
};

describe("bank CSV layouts from their content", () => {
  it("finds Bank of America's table below its summary lines and leaves the opening balance out", async () => {
    const { guess, errors, rows } = await read(BOFA);
    expect(guess.layout).toBe("Bank of America");
    expect(guess.mapping).toMatchObject({ skipRows: 5, date: { column: "Date", format: "MM/DD/YYYY" }, amount: { mode: "single", column: "Amount", invert: false } });
    expect(guess.reasons[0]).toBe("The first 5 lines are a summary; the table starts at line 6.");
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      ["2026-06-02", -8450n, "RIVER MARKET 0601 PURCHASE"],
      ["2026-06-15", 200000n, "ACME WORKS PAYROLL"],
      ["2026-06-28", -100000n, "MAPLE RENT"],
    ]);
  });

  it("still reports an unreadable amount on any other line", async () => {
    const { errors } = await read(BOFA.replace('"-84.50"', '"n/a"'));
    expect(errors).toHaveLength(1);
  });

  it("reads Wells Fargo's rows without a header: the check number is not the amount", async () => {
    const { guess, errors, rows } = await read(WELLS, "checking");
    expect(guess.layout).toBe("Wells Fargo");
    expect(guess.mapping).toMatchObject({ hasHeader: false, date: { column: 0 }, description: { column: 4 }, amount: { column: 1, invert: false } });
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      ["2026-06-02", -8450n, "PURCHASE AUTHORIZED ON 06/01 RIVER MARKET"],
      ["2026-06-09", -12000n, "CHECK # 1041"],
      ["2026-06-15", 200000n, "ACME WORKS PAYROLL"],
    ]);
  });

  it("turns Discover's and American Express's signs around, whichever account is chosen or none", async () => {
    const discover = await read(DISCOVER);
    expect(discover.guess.layout).toBe("Discover");
    expect(discover.rows.map((r) => r[1])).toEqual([-8450n, -1525n, 9975n]);
    const amex = await read(AMEX);
    expect(amex.guess.reasons).toEqual(["The card payments in it are negative and 2 of 3 other rows are positive, so charges are positive in this file. The signs are turned around: a charge is money out."]);
    expect(amex.rows.map((r) => r[1])).toEqual([-8450n, -1525n, 500n, 9475n]);
    expect((await read(AMEX, "credit")).rows.map((r) => r[1])).toEqual([-8450n, -1525n, 500n, 9475n]);
  });

  it("leaves a file with negative charges, a checking account and a savings account alone", async () => {
    const usual = "Date,Description,Amount\n06/02/2026,RIVER MARKET,-84.50\n06/20/2026,PAYMENT - THANK YOU,94.75\n";
    expect((await read(usual, "credit")).guess).toMatchObject({ reasons: [], mapping: { amount: { invert: false } } });
    // Deposits outnumber the one card payment: a bank account, not a card.
    const savings = "Date,Description,Amount\n06/02/2026,DEPOSIT,84.50\n06/03/2026,INTEREST,1.50\n06/20/2026,CARD PAYMENT,-94.75\n";
    expect((await read(savings)).guess.mapping.amount).toMatchObject({ invert: false });
    expect((await read(AMEX, "checking")).guess.mapping.amount).toMatchObject({ invert: false });
  });

  it("goes by the majority on a card without payments, and says nothing when payments and charges agree", () => {
    const rows = (...cents: bigint[]) => cents.map((amountCents) => ({ description: "SHOP", amountCents }));
    expect(chargesArePositive(rows(100n, 200n, -50n), { account: true, layout: false })?.reason).toContain("2 of 3 rows are positive and the account is a card");
    expect(chargesArePositive(rows(100n, -200n), { account: true, layout: false })).toBeNull();
    expect(chargesArePositive(rows(100n, 200n), { account: false, layout: false })).toBeNull();
    expect(chargesArePositive([{ description: "PARKING PAYMENT", amountCents: -100n }, ...rows(-200n, -300n)], { account: true, layout: false })).toBeNull();
  });

  it("reads an ordinary file as before, with no remarks", () => {
    expect(guessBankCsv(parseCsv("Date,Description,Amount\n2026-06-02,SHOP,-1.00\n"))).toEqual({
      layout: null,
      reasons: [],
      mapping: { hasHeader: true, date: { column: "Date", format: "YYYY-MM-DD" }, description: { column: "Description" }, amount: { mode: "single", column: "Amount", invert: false } },
    });
    expect(guessBankCsv(parseCsv("a,b\n1,2\n"))).toBeUndefined();
  });

  it("sees day-first dates further down than the first rows", () => {
    const rows = parseCsv(`Date,Description,Amount\n${"03/04/2026,SHOP,-1.00\n".repeat(8)}25/04/2026,SHOP,-1.00\n`);
    expect(guessBankCsv(rows)?.mapping.date.format).toBe("DD/MM/YYYY");
  });
});
