import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, guessHistoryMapping, mapHistoryRows, parseCsv, type HistoryMapping, type IsoDate, type MappedRow } from "@meridian/shared";
import { account, connection, householdSetting, importLog, transaction } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { seededRandom } from "../test/randomLedger.js";
import { linkFeedAccount } from "./accounts.js";
import { importCsvFile, matchCsvFile } from "./csvImport.js";
import { historyCategories, historyNames, matchHistory, runHistoryImport, suggestAccount, suggestCategory, uniqueNames } from "./historyImport.js";
import { ingestTransactions, type IncomingTransaction } from "./ingest.js";
import { answerPurchaseQuestion, listPurchaseQuestions } from "./purchaseQuestions.js";

/**
 * Random households at the end of another app's history (docs/improvements.md, "The end of a
 * history"). Each has 20 days of purchases, a history of the first 14, and the bank's rows, which
 * reach the ledger by daily syncs, by one CSV file, or by an account linked later. The world knows
 * how many purchases of each amount there were, so it can say of every question and of every row
 * "probably there" what the right answer is, answer it, and check that the ledger then has
 * exactly the purchases: nothing twice, nothing missing.
 *
 * `HISTORY_WORLDS` sets how many worlds (12 in the checks), `HISTORY_FROM` skips seeds. With more
 * worlds the last line printed is the count the default was chosen by. `HISTORY_EARLIER=12` begins
 * the history 12 days before the bank's list: which coffee the list begins with is then a guess, a
 * known limit, so such a run only counts what is there twice or missing. So does a run with
 * `HISTORY_CASH=0.03`, where the bank lacks that share of the history's purchases (paid in cash or by another
 * card, entered in the other app all the same), and with `HISTORY_SHORT=6`, where the bank's list begins
 * that many days later than the sync asked for.
 */
const WORLDS = Number(process.env.HISTORY_WORLDS ?? 12);
const FROM = Number(process.env.HISTORY_FROM ?? 0);
const EARLIER = Number(process.env.HISTORY_EARLIER ?? 0);
const CASH = Number(process.env.HISTORY_CASH ?? 0);
const SHORT = Number(process.env.HISTORY_SHORT ?? 0);
/** The bank is asked for what it dates from here on. */
const LISTED = "2026-09-20";
/** Where the history begins. */
const START = addDays(LISTED, -EARLIER);
const END = addDays(LISTED, 13);
const LAST = addDays(END, 6);
const TODAY = addDays(LAST, 7);
const AUDIT = { userId: null, batchId: "00000000-0000-4000-8000-0000000007c2" };
const CLOCK = { today: TODAY, now: new Date(`${TODAY}T18:00:00Z`) };

/** A shop with the bank's text, the other app's words, and its prices. The coffee and the bus cost the same every time; round prices are met at several shops. */
const SHOPS = [
  { bank: "SQ *CRNR 11", app: "Coffee", daily: 0.6, prices: [400] },
  { bank: "METRO GATE 7", app: "Bus", daily: 0.5, prices: [275] },
  { bank: "RIVER MKT 0231", app: "Weekly food", daily: 0.3, prices: null },
  { bank: "PAGES AND CO", app: "Books", daily: 0.12, prices: [1000, 1500, 2000] },
  { bank: "TST* NOODLE", app: "Lunch", daily: 0.35, prices: [1000, 1200, 1500] },
  { bank: "PHARMA PLUS 4", app: "Pharma Plus", daily: 0.15, prices: [1000, 2000, 899] },
  { bank: "GAS N GO", app: "Fuel", daily: 0.15, prices: [2000, 3000, 4000] },
] as const;

interface Purchase {
  n: number;
  shop: (typeof SHOPS)[number];
  day: IsoDate;
  posted: IsoDate;
  cents: bigint;
  /** Whether the other app had it when the history was exported. */
  exported: boolean;
  /** Whether the bank has it. */
  banked: boolean;
}
/** What the world is made hard by; `exact`: every purchase must be there once, else it is only counted. */
interface Kind {
  cash: number;
  short: number;
  exact: boolean;
}
interface Tally {
  asked: number;
  askedSame: number;
  listed: number;
  listedSame: number;
  /** Rows too many and too few in the ledger at the end, with every question answered. */
  twice: number;
  missing: number;
}

describe.skipIf(!TEST_DATABASE_URL)("random households at the end of a history", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  async function world(seed: number, tally: Tally, kind: Kind): Promise<void> {
    const rand = seededRandom(seed + 1);
    await t.client.unsafe(`truncate "transaction", account, connection, import_log, payee, category, household_setting restart identity cascade`);
    await t.db.insert(householdSetting).values({ id: 1, planStartMonth: "2026-09" });
    const [own] = await t.db.insert(account).values({ name: "Everyday", type: "checking", taxTreatment: "taxable" }).returning({ id: account.id });
    const mode = (["sync", "csv", "link"] as const)[seed % 3]!;
    // Half of the banks say when a purchase was made; the others only when it posted. Some list it as pending first.
    const saysWhen = rand() < 0.5;
    const pendingFirst = rand() < 0.4;
    const bankWords = rand() < 0.3;
    const purchases: Purchase[] = [{ n: 0, shop: SHOPS[2], day: LISTED, posted: LISTED, cents: -80_000n, exported: true, banked: true }];
    // Its own numbers, so that a kind changes nothing else about a seed.
    const luck = seededRandom(seed + 100_001);
    for (let day = START; day <= LAST; day = addDays(day, 1)) {
      for (const shop of SHOPS) {
        if (rand() >= shop.daily) continue;
        const cents = shop.prices ? shop.prices[Math.floor(rand() * shop.prices.length)]! : 2000 + Math.floor(rand() * 9000);
        // The other app reads the bank too: one in seven purchases of its last two days is not in it yet.
        const late = day >= addDays(END, -1) && rand() < 0.15;
        const exported = day <= END && !late;
        purchases.push({ n: purchases.length, shop, day, posted: addDays(day, Math.floor(rand() * 4)), cents: -BigInt(cents), exported, banked: !(exported && luck() < kind.cash) });
      }
    }
    const inHistory = purchases.filter((p) => p.exported);

    const csvText = ["Date,Account,Merchant,Original Statement,Category,Amount", ...inHistory.map((p) => `${p.day},Everyday,${p.shop.app},${bankWords ? p.shop.bank : ""},${p.shop.app},${(Number(p.cents) / 100).toFixed(2)}`)].join("\n");
    const table = parseCsv(csvText);
    const mapping = { ...guessHistoryMapping(table)!.mapping, joinSplitRows: true } as HistoryMapping;
    const file = await mapHistoryRows(table, mapping);
    const names = await historyNames(t.db);
    const accounts = [...new Set(file.rows.map((r) => r.account))].map((n) => suggestAccount(n, names));
    const options = { excluded: "transfer", importSuspects: false } as const;
    expect((await matchHistory(t.db, file, accounts, options, TODAY)).counts.fresh).toBe(inHistory.length);
    const categories = uniqueNames(historyCategories(file.rows).map((c) => suggestCategory(c.key, c.totalCents, names)));
    const [log] = await t.db.insert(importLog).values({ kind: "csv.history", rawPayload: { csvText, mapping, accounts, categories, options } }).returning({ id: importLog.id });
    await runHistoryImport(t.db, log!.id, { today: TODAY });

    const dated = (p: Purchase) => (saysWhen ? p.day : p.posted);
    const listed = purchases.filter((p) => p.banked && (mode === "csv" ? p.posted : dated(p)) >= addDays(LISTED, kind.short));
    const ledger = async () => {
      const count = new Map<bigint, number>();
      for (const r of await t.db.select({ cents: transaction.amountCents }).from(transaction)) count.set(r.cents, (count.get(r.cents) ?? 0) + 1);
      return count;
    };
    const truth = (known: (p: Purchase) => boolean) => {
      const count = new Map<bigint, number>();
      for (const p of purchases) if (known(p)) count.set(p.cents, (count.get(p.cents) ?? 0) + 1);
      return count;
    };
    /** What the ledger has too many (+) or too few (-) of, by amount. */
    const wrongBy = (have: Map<bigint, number>, want: Map<bigint, number>) =>
      [...new Set([...have.keys(), ...want.keys()])].flatMap((c) => ((have.get(c) ?? 0) === (want.get(c) ?? 0) ? [] : [`${c}: ${(have.get(c) ?? 0) - (want.get(c) ?? 0)}`])).sort();
    const where = `seed ${seed} (${mode}${saysWhen ? ", says when" : ""}${pendingFirst ? ", pending first" : ""}${bankWords ? ", bank's words" : ""})`;
    const answered = new Set<string>();
    /** Answer every question as someone who knows the purchases would: the same as long as the ledger has more of that amount than there were. */
    const answerAll = async (known: (p: Purchase) => boolean) => {
      for (let i = 0; i < 50; i++) {
        const [q] = await listPurchaseQuestions(t.db);
        if (!q) return;
        const key = `${q.history.id}:${q.bank.id}`;
        expect(answered.has(key), `seed ${seed}: asked twice`).toBe(false);
        answered.add(key);
        const cents = BigInt(q.bank.amountCents);
        const same = ((await ledger()).get(cents) ?? 0) > (truth(known).get(cents) ?? 0);
        tally.asked++;
        if (same) tally.askedSame++;
        await answerPurchaseQuestion(t.db, { historyId: q.history.id, bankId: q.bank.id, same }, AUDIT, CLOCK);
      }
      throw new Error(`seed ${seed}: the questions do not end`);
    };
    const itemsOn = (day: IsoDate): IncomingTransaction[] =>
      listed.flatMap((p): IncomingTransaction[] =>
        p.posted <= day
          ? [{ externalId: `f${p.n}`, date: dated(p), postedAt: new Date(`${p.posted}T12:00:00Z`), amountCents: p.cents, description: p.shop.bank, pending: false }]
          : pendingFirst && p.day <= day
            ? [{ externalId: `p${p.n}`, date: p.day, amountCents: p.cents, description: p.shop.bank, pending: true }]
            : [],
      );
    const sync = (accountId: string, day: IsoDate) => ingestTransactions(t.db, itemsOn(day), { accountId, source: "simplefin", rules: [], windowStart: LISTED });

    if (mode === "sync") {
      for (let day = addDays(END, Math.floor(rand() * 3)); day <= TODAY; day = addDays(day, 1 + Math.floor(rand() * 2))) {
        await sync(own!.id, day);
        // The bank knows a purchase once it lists it; the history knew its own from the start.
        if (rand() < 0.5) await answerAll((p) => p.exported || p.posted <= day || (pendingFirst && p.day <= day));
      }
      await sync(own!.id, TODAY);
    } else if (mode === "link") {
      const [conn] = await t.db.insert(connection).values({ type: "simplefin", name: "Bank" }).returning({ id: connection.id });
      const [fed] = await t.db.insert(account).values({ name: "Bank checking", type: "checking", taxTreatment: "taxable", connectionId: conn!.id, externalId: "A1" }).returning({ id: account.id });
      await sync(fed!.id, TODAY);
      await linkFeedAccount(t.db, { accountId: own!.id, feedAccountId: fed!.id });
      await sync(own!.id, TODAY);
    } else {
      const rows: MappedRow[] = listed.map((p, rowIndex) => ({ rowIndex, date: p.posted, amountCents: p.cents, description: p.shop.bank, externalId: `csv2:${p.n}` }));
      const { suspects } = await matchCsvFile(t.db, own!.id, rows);
      const have = await ledger();
      const all = truth(() => true);
      const twins = new Map<bigint, number>();
      const byId = new Map(rows.map((r) => [r.externalId, r]));
      const wrong = new Set<string>();
      const { duplicates } = await matchCsvFile(t.db, own!.id, rows);
      for (const r of rows) if (!duplicates.has(r.externalId)) twins.set(r.amountCents, (twins.get(r.amountCents) ?? 0) + 1);
      for (const id of suspects.keys()) {
        const cents = byId.get(id)!.amountCents;
        const extra = have.get(cents)! + twins.get(cents)! - all.get(cents)!;
        const right = extra > 0;
        tally.listed++;
        if (right) {
          tally.listedSame++;
          twins.set(cents, twins.get(cents)! - 1);
        } else wrong.add(id);
      }
      // The household leaves the listed rows out, and imports those that are other purchases from a file of their own.
      await importCsvFile(t.db, { accountId: own!.id, rows: rows.filter((r) => !wrong.has(r.externalId)) });
      if (wrong.size > 0) await importCsvFile(t.db, { accountId: own!.id, rows: rows.filter((r) => wrong.has(r.externalId)), importSuspects: true });
      if (kind.exact) expect(wrongBy(await ledger(), all), `${where}, the file`).toEqual([]);
      // The bank is connected afterwards: its rows are those of the file.
      await sync(own!.id, TODAY);
    }
    await answerAll(() => true);
    const left = wrongBy(await ledger(), truth(() => true));
    for (const w of left) {
      const n = Number(w.split(" ")[1]);
      if (n > 0) tally.twice += n;
      else tally.missing -= n;
    }
    if (kind.exact) expect(left, where).toEqual([]);
    const before = await t.db.execute(sql`select id, amount_cents from "transaction" order by id`);
    await sync(own!.id, TODAY);
    expect(await listPurchaseQuestions(t.db), `seed ${seed}: asked again`).toEqual([]);
    expect(await t.db.execute(sql`select id, amount_cents from "transaction" order by id`)).toEqual(before);
  }

  const run = async (kind: Kind) => {
    const tally: Tally = { asked: 0, askedSame: 0, listed: 0, listedSame: 0, twice: 0, missing: 0 };
    const failures: string[] = [];
    for (let seed = FROM; seed < FROM + WORLDS; seed++) {
      try {
        await world(seed, tally, kind);
      } catch (err) {
        failures.push((err as Error).message.split("\n")[0]! + JSON.stringify((err as { actual?: unknown }).actual ?? null));
      }
    }
    // Past vitest, which keeps what a passing test logs to itself.
    if (WORLDS > 12) process.stderr.write(`${JSON.stringify({ worlds: WORLDS, ...kind, failed: failures.length, ...tally })}\n`);
    expect(failures).toEqual([]);
    return tally;
  };

  it(`every purchase is there once after the answers (${WORLDS} worlds)`, { timeout: 60_000 + WORLDS * 3_000 }, async () => {
    await run({ cash: CASH, short: SHORT, exact: EARLIER === 0 && CASH === 0 && SHORT === 0 });
  });

  // One in thirty purchases of the history the bank does not have, and a list that begins six days later than asked for. Added or asked about, a
  // purchase after the end is never dropped. One purchase of the 12 worlds is: seed 10 has a bus fare of the 30th that the bank lacks and one of the 3rd,
  // the history's last day, that the history lacks. On a day the history covers an equal amount is its row, and nothing in the data says otherwise.
  it.skipIf(WORLDS > 12)("where the bank lacks some of the history's purchases, one that cannot be told apart is lost in 12 worlds", { timeout: 120_000 }, async () => {
    expect((await run({ cash: 0.03, short: 6, exact: false })).missing).toBeLessThanOrEqual(1);
  });
});
