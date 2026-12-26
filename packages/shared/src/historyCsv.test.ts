import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv.js";
import { guessDelimiter, guessHistoryMapping, historyCategoryKey, isJoinedRow, mapHistoryRows, parseDelimited, type HistoryMappingInput } from "./historyCsv.js";

/** Every file here is constructed from the layouts listed in docs/improvements.md, with invented rows. */
const read = async (text: string, change: (m: HistoryMappingInput) => HistoryMappingInput = (m) => m) => {
  const delimiter = guessDelimiter(text);
  const rows = await parseDelimited(text, delimiter);
  const guess = guessHistoryMapping(rows, delimiter)!;
  const file = await mapHistoryRows(rows, change(guess.mapping));
  return { ...guess, ...file, brief: file.rows.map((r) => [r.account, r.date, r.amountCents, r.payee, r.category]) };
};

describe("parseDelimited", () => {
  it("reads what parseCsv reads", async () => {
    for (const text of ['\ufeffa,b\r\n"x, ""y""\nz",2\n\n,\n3,', 'a,"b"c,d\n"open, end', "", "\n\n", "a\rb,\r\n"]) expect(await parseDelimited(text, ",")).toEqual(parseCsv(text));
  });
  it("lets other work run between slices", async () => {
    let pauses = 0;
    await parseDelimited("a,b\n".repeat(10_000), ",", async () => void pauses++);
    expect(pauses).toBe(5);
  });
});

describe("the exports of the common apps", () => {
  it("Mint: unsigned amounts with debit or credit beside them; alike rows with other categories are one purchase", async () => {
    const f = await read(`"Date","Description","Original Description","Amount","Transaction Type","Category","Account Name","Labels","Notes"
"1/05/2023","River Market","RIVER MKT 0231","60.00","debit","Groceries","Everyday Checking","",""
"1/05/2023","River Market","RIVER MKT 0231","24.50","debit","Household","Everyday Checking","trip",""
"1/06/2023","Acme Works","ACME PAYROLL","2000.00","credit","Paycheck","Everyday Checking","","January"
"1/07/2023","Card Payment","CARD PMT","84.50","debit","Credit Card Payment","Everyday Checking","",""
`);
    expect(f.mapping).toMatchObject({ app: "mint", amount: { mode: "typed" }, joinSplitRows: true, date: { format: "MM/DD/YYYY" } });
    expect(f.rows).toHaveLength(3);
    expect(f.rows[0]).toMatchObject({ amountCents: -8450n, category: "", joined: true, tags: ["trip"], original: "RIVER MKT 0231", lines: [{ amountCents: -6000n, category: "Groceries" }, { amountCents: -2450n, category: "Household" }] });
    expect(f.rows[1]).toMatchObject({ amountCents: 200000n, notes: "January", category: "Paycheck", lines: null });
  });

  it("Actual: a split's total row and its parts, transfers named by the other account, protected text", async () => {
    const f = await read(`\ufeffAccount,Date,Payee,Notes,Category_Group,Category,Amount,Split_Amount,Cleared
Checking,2024-02-01,River Market,(SPLIT INTO 2) weekly,,,0,-84.5,Cleared
Checking,2024-02-01,River Market,(SPLIT 1 OF 2) food,Everyday,Groceries,-60,0,Cleared
Checking,2024-02-01,River Market,(SPLIT 2 OF 2) ,Everyday,Household,-24.5,0,Cleared
Checking,2024-02-02,Savings,,,,-100,0,Not cleared
Savings,2024-02-02,Checking,'-note,,,100,0,Not cleared
Checking,2024-02-03,Starting Balance,,Income,Starting Balances,500,0,Reconciled
`);
    expect(f.mapping).toMatchObject({ app: "actual", group: { column: "Category_Group" }, joinSplitRows: false });
    expect(f.errors).toEqual([]);
    expect(f.rows.map((r) => [r.amountCents, r.transfer, r.balanceEntry, r.notes])).toEqual([[-8450n, false, false, "weekly"], [-10000n, true, false, ""], [10000n, true, false, "-note"], [50000n, false, true, ""]]);
    expect(f.rows[0]!.lines).toEqual([{ amountCents: -6000n, category: "Everyday: Groceries", memo: "food" }, { amountCents: -2450n, category: "Everyday: Household", memo: "" }]);
  });

  it("YNAB: outflow and inflow columns, marked splits with a transfer among the parts, a transfer payee", async () => {
    const f = await read(`"Account","Flag","Date","Payee","Category Group/Category","Category Group","Category","Memo","Outflow","Inflow","Cleared"
"Checking","","03/01/2024","River Market","Food: Groceries","Food","Groceries","Split (1/2) milk","$10.00","$0.00","Cleared"
"Checking","","03/01/2024","Transfer : Savings","","","","Split (2/2) ","$5.00","$0.00","Cleared"
"Checking","","03/02/2024","Transfer : Savings","","","","","$100.00","$0.00","Cleared"
"Checking","","03/03/2024","Acme Works","Inflow: Ready to Assign","Inflow","Ready to Assign","","$0.00","$2,000.00","Cleared"
`);
    expect(f.mapping.app).toBe("ynab");
    expect(f.rows.map((r) => [r.amountCents, r.payee, r.transfer])).toEqual([[-1500n, "River Market", false], [-10000n, "Transfer : Savings", true], [200000n, "Acme Works", false]]);
    expect(f.rows[0]!.lines).toEqual([{ amountCents: -1000n, category: "Food: Groceries", memo: "milk" }, { amountCents: -500n, category: "", memo: "Transfer : Savings", transfer: true }]);
    expect(f.rows[2]!.category).toBe("Inflow: Ready to Assign");
  });

  it("Copilot: spending is positive, seen from the income rows; excluded and pending marks", async () => {
    const f = await read(`date,name,amount,status,category,parent category,excluded,tags,type,account,account mask,note,recurring
2024-04-01,River Market,12.00,posted,Groceries,Food,false,"a,b",regular,Checking,1234,,
2024-04-02,Acme Works,-900.00,posted,Salary,Income,false,,income,Checking,1234,,
2024-04-03,Corner Cafe,4.00,pending,Cafes,Food,false,,regular,Checking,1234,,
2024-04-04,Old Loan,50.00,posted,Loans,,true,,regular,Checking,1234,,
2024-04-05,Move,70.00,posted,,,false,,internal transfer,Checking,1234,,
`);
    expect(f.mapping).toMatchObject({ app: "copilot", amount: { mode: "single", invert: true }, group: { column: "parent category" } });
    expect(f.rows.map((r) => [r.amountCents, r.pending, r.excluded, r.transfer])).toEqual([[-1200n, false, false, false], [90000n, false, false, false], [-400n, true, false, false], [-5000n, false, true, false], [-7000n, false, false, true]]);
    expect(f.rows[0]!.tags).toEqual(["a", "b"]);
  });

  it("income tax is spending, and income rows that disagree with the others are said", async () => {
    const head = "date,name,amount,status,category,parent category,excluded,tags,type,account,account mask,note,recurring\n";
    const row = (amount: string, category: string) => `2024-04-01,${category},${amount},posted,${category},,false,,regular,Checking,1234,,\n`;
    const paid = await read(head + row("-3000.00", "Salary") + row("300.00", "Income Tax") + row("100.00", "State Income Tax") + row("50.00", "Food"));
    expect(paid.mapping).toMatchObject({ amount: { invert: true } });
    expect(paid.rows.map((r) => r.amountCents)).toEqual([300000n, -30000n, -10000n, -5000n]);
    // One positive salary and five positive purchases: nothing tells the sign of spending.
    const unclear = guessHistoryMapping(parseCsv(head + row("3000.00", "Salary") + ["10", "20", "30", "40", "50"].map((a) => row(a, "Food")).join("")))!;
    expect(unclear.mapping).toMatchObject({ amount: { invert: false } });
    expect(unclear.reasons.join(" ")).toContain("check that a purchase shows as money out");
  });

  it("Monarch, Rocket Money, Simplifi and Quicken are told apart by their columns", async () => {
    const monarch = await read("Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags\n2024-05-01,River Market,Groceries,Checking (...1234),RIVER MKT 0231,,-12.00,\n2024-05-02,Acme,Paychecks,Checking (...1234),ACME PAY,,900.00,\n");
    expect(monarch.mapping).toMatchObject({ app: "monarch", original: { column: "Original Statement" }, amount: { invert: false } });
    const rocket = await read("Date,Original Date,Account Type,Account Name,Account Number,Institution Name,Name,Custom Name,Amount,Description,Category,Note,Ignored From,Tax Deductible\n2024-05-01,2024-05-01,Cash,Checking,1234,Bank,River Market,,12.00,RIVER MKT 0231,Groceries,,,\n2024-05-02,2024-05-02,Cash,Checking,1234,Bank,Shoes,New shoes,80.00,SHOE CO,Shopping,,everything,\n");
    expect(rocket.mapping).toMatchObject({ app: "rocket_money", payee: { column: "Custom Name" }, payeeElse: { column: "Name" }, original: { column: "Description" }, amount: { invert: true } });
    expect(rocket.rows.map((r) => [r.payee, r.amountCents, r.excluded])).toEqual([["River Market", -1200n, false], ["New shoes", -8000n, true]]);
    const simplifi = await read("Date,Account,Status,Payee,Category,Tags,Notes,Amount\n5/1/2024,Checking,Cleared,River Market,Groceries,,,-12.00\n");
    expect(simplifi.mapping.app).toBe("simplifi");
    const quicken = await read("All accounts\n,Date,Account,Num,Payee,Memo/Notes,Category,Tag,Clr,Amount\n,5/1/2024,Checking,,River Market,,Food:Groceries,,c,-12.00\n,5/2/2024,Checking,,Move,,[Savings],,c,-50.00\n");
    expect(quicken.mapping).toMatchObject({ app: "quicken", skipRows: 1 });
    expect(quicken.rows.map((r) => [r.category, r.transfer])).toEqual([["Food: Groceries", false], ["", true]]);
  });

  it("any other file: semicolons, ISO times, no account column, a minus sign from a word processor", async () => {
    const f = await read("Date;Description;Category;Amount\n2024-06-01T10:00:00Z;Shop;Food;\u221212.00\n2024-06-02T00:00:00Z;Shop;Food;x\n");
    expect(f.mapping).toMatchObject({ app: "other", delimiter: ";" });
    expect(f.brief).toEqual([["This file", "2024-06-01", -1200n, "Shop", "Food"]]);
    expect(f.errors).toEqual([{ rowIndex: 2, message: "Unreadable amount" }]);
    expect(guessHistoryMapping([["a", "b"], ["1", "2"]])).toBeUndefined();
  });
});

describe("rows", () => {
  const head = "Date,Account,Payee,Original Description,Category,Amount\n";
  it("keeps equal purchases apart, by an id that does not move with the category or the payee's name", async () => {
    const a = await read(`${head}2024-01-01,A,Cafe,CAFE 1,Food,-4.00\n2024-01-01,A,Cafe,CAFE 1,Food,-4.00\n2024-01-01,B,Cafe,CAFE 1,Food,-4.00\n`);
    expect(new Set(a.rows.map((r) => r.externalId)).size).toBe(3);
    expect(a.rows[1]!.externalId).toBe(`${a.rows[0]!.externalId}:1`);
    const b = await read(`${head}2024-01-01,A,Corner Cafe,CAFE 1,Eating out,-4.00\n`);
    expect(b.rows[0]!.externalId).toBe(a.rows[0]!.externalId);
  });
  it("joins alike rows only when their categories all differ, and counts them when joining is off", async () => {
    const text = `${head}2024-01-01,A,Shop,SHOP,Food,-4.00\n2024-01-01,A,Shop,SHOP,Home,-6.00\n2024-01-02,A,Shop,SHOP,Food,-1.00\n2024-01-02,A,Shop,SHOP,Food,-2.00\n2024-01-03,A,Shop,SHOP,Food,-3.00\n2024-01-03,A,Shop,SHOP,Home,3.00\n`;
    const on = await read(text);
    expect(on.rows.map((r) => r.amountCents)).toEqual([-1000n, -100n, -200n, -300n, 300n]);
    const off = await read(text, (m) => ({ ...m, joinSplitRows: false }));
    expect(off.rows).toHaveLength(6);
    expect(off.looksSplit).toBe(1);
    // The joined row keeps the file's rows, with the ids they have when they are not joined.
    expect(on.rows[0]!.apart!.map((r) => [r.amountCents, r.category, r.externalId])).toEqual(off.rows.slice(0, 2).map((r) => [r.amountCents, r.category, r.externalId]));
    expect([on.rows[0]!.externalId, on.rows[1]!.externalId].map(isJoinedRow)).toEqual([true, false]);
  });
  it("names a category by its group and name", () => {
    expect(historyCategoryKey("Food", "Groceries")).toBe("Food: Groceries");
    expect(historyCategoryKey("", "Food:Groceries")).toBe("Food: Groceries");
    expect(historyCategoryKey("Food", "Food: Groceries")).toBe("Food: Groceries");
    expect(historyCategoryKey("Food", "food")).toBe("food");
    expect(historyCategoryKey("Food", "")).toBe("");
  });
});
