import type { SimInput } from "@meridian/shared";
import { fixtureSimInput } from "@meridian/shared/src/retirement/testFixtures.js";
import { afterEach, describe, expect, it } from "vitest";
import { W, YR, ZERO_YIELDS, so, yr } from "../loopTestKit.js";
import { prepare } from "../prepare.js";
import type { PathScores } from "../score.js";
import { simulatePathDetail, simulateRun } from "../simulate.js";
import { PATH_FLAG } from "../state.js";
import { CH, CH_REC } from "../tax/charges/index.js";
import { SO } from "../tax/layout.js";
import { withEngineData } from "../testing/engineData.js";
import { account, buildSimInput, cashAccount } from "../testing/index.js";
import { type SimPool, type SimProgress, createSimPool } from "./index.js";

// Phase 5 optimizers.md §3.6 (step A6): `pool.score`, the columns a study compares. The figures a
// whole run also has must be the run's bit for bit; the others are derived by hand or summed from
// a path's detail.

const pools: SimPool[] = [];
const pool = (threads: number): SimPool => {
  const p = createSimPool({ threads });
  pools.push(p);
  return p;
};
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
});

/** The shared fixture: a couple with wages, contributions, a pension, benefits and a conversion schedule. */
function fixture(paths: number, model?: SimInput["settings"]["returnModel"]): SimInput {
  const input = withEngineData(fixtureSimInput());
  return { ...input, settings: { ...input.settings, paths, ...(model === undefined ? {} : { returnModel: model }) } };
}

const COLUMNS = ["success", "free", "deferred", "spend", "federalTax", "charges", "irmaa", "stateTax", "socialSecurity", "convertedReal", "convertingYears", "taxFromPreTaxYears"] as const;

/** Every column's bytes. */
const bytes = (s: PathScores, from = s.from, to = s.to) =>
  COLUMNS.map((name) => {
    const v = s[name].slice(from - s.from, to - s.from);
    return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
  });

describe("O20 the scores of a range", () => {
  it("O20 [0, 2000) and [2000, 5000) are [0, 5000); 0, 1 and 3 threads agree, whatever the chunks", async () => {
    const input = fixture(5000);
    const inline = pool(0);
    const whole = await inline.score(input, { from: 0, to: 5000 });
    expect([whole.from, whole.to, whole.free.length]).toEqual([0, 5000, 5000]);
    const three = pool(3);
    const first = await three.score(input, { from: 0, to: 2000 });
    const rest = await three.score(input, { from: 2000, to: 5000 }, { chunkPaths: 170 });
    expect(bytes(first)).toEqual(bytes(whole, 0, 2000));
    expect(bytes(rest)).toEqual(bytes(whole, 2000, 5000));
    expect(bytes(await pool(1).score(input, { from: 0, to: 2000 }))).toEqual(bytes(first));
  }, 120_000);

  it("the scores of a range do not depend on the run's path count: 2,000 paths are the first 2,000 of 5,000", async () => {
    const p = pool(0);
    expect(bytes(await p.score(fixture(2000), { from: 0, to: 2000 }))).toEqual(bytes(await p.score(fixture(5000), { from: 0, to: 2000 })));
  }, 120_000);
});

describe("the scores against a whole run and a path's detail", () => {
  it("success, ending wealth, federal tax and spending are the run's, bit for bit", async () => {
    const input = fixture(600);
    const run = prepare(input);
    const summary = simulateRun(run);
    const s = await pool(2).score(input, { from: 0, to: 600 });
    for (let k = 0; k < 600; k++) {
      expect(s.success[k]).toBe(summary.flags[k]! & PATH_FLAG.SUCCESS ? 1 : 0);
      expect(s.deferred[k]).toBe(summary.deferredReal[k]);
      expect(s.free[k]).toBe(summary.endReal[k]! - summary.deferredReal[k]!);
      expect(s.federalTax[k]).toBe(summary.taxesReal[k]);
      expect(s.spend[k]).toBe(summary.spendReal[k]);
    }
  });

  it("one pool runs and scores in turn, and a score's progress counts its range", async () => {
    const p = pool(2);
    const input = fixture(600);
    const before = await p.run(input);
    const reports: SimProgress[] = [];
    const s = await p.score(input, { from: 100, to: 600 }, { onProgress: (r) => reports.push(r) });
    expect(reports.map((r) => [r.donePaths, r.totalPaths])).toEqual([[250, 500], [500, 500]]);
    expect(s.success.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(before.successPaths);
    expect((await p.run(input)).summary.digest).toBe(before.summary.digest);
  }, 60_000);

  it("charges, IRMAA and state tax are the sums of the path's own years in today's dollars (step A3)", async () => {
    // Incomes high enough for surcharges: twelve times the pension.
    const base = fixture(20);
    const input: SimInput = {
      ...base,
      incomes: base.incomes.map((i) => (i.kind === "pension" ? { ...i, annualCents: String(BigInt(i.annualCents) * 12n) } : i)),
      settings: { ...base.settings, charges: { ...base.settings.charges, irmaa: true, stateTax: true } },
    };
    const run = prepare(input);
    const s = await pool(0).score(input, { from: 0, to: 20 });
    for (let k = 0; k < 20; k++) {
      const detail = simulatePathDetail(run, k);
      let total = 0;
      let irmaa = 0;
      let stateTax = 0;
      for (let t = 0; t < detail.rows; t++) {
        const c = (slot: number) => detail.charges[t * CH_REC + slot]!;
        const c0 = yr(detail, t, YR.CPI_START);
        total += yr(detail, t, YR.OTHER_CHARGES) / c0;
        irmaa += (c(CH.IRMAA_B_0) + c(CH.IRMAA_B_1) + c(CH.IRMAA_D_0) + c(CH.IRMAA_D_1)) / c0;
        stateTax += c(CH.STATE_TAX) / c0;
      }
      expect(s.charges[k]).toBeCloseTo(total, 4);
      expect(s.irmaa[k]).toBeCloseTo(irmaa, 6);
      expect(s.stateTax[k]).toBeCloseTo(stateTax, 6);
    }
    expect(Math.max(...s.irmaa)).toBeGreaterThan(0);
    expect(Math.min(...s.stateTax)).toBeGreaterThan(0);
    expect(Math.min(...s.charges)).toBeGreaterThan(0);
  }, 60_000);

  it("Social Security, conversions and conversion years are the sums of the path's own years", async () => {
    const input = fixture(20);
    const run = prepare(input);
    const s = await pool(0).score(input, { from: 0, to: 20 });
    for (let k = 0; k < 20; k++) {
      const d = simulatePathDetail(run, k);
      let ss = 0;
      let converted = 0;
      let years = 0;
      for (let t = 0; t < d.rows; t++) {
        const cpi = yr(d, t, YR.CPI_START);
        ss += (so(d, t, SO.BENEFIT) + so(d, t, SO.BENEFIT + 1)) / cpi;
        converted += yr(d, t, YR.CONVERSIONS) / cpi;
        if (yr(d, t, YR.CONVERSIONS) > 0) years++;
      }
      expect(s.socialSecurity[k]).toBeCloseTo(ss, 6);
      expect(s.convertedReal[k]).toBeCloseTo(converted, 6);
      expect(s.convertingYears[k]).toBe(years);
    }
    expect(s.socialSecurity[0]).toBeGreaterThan(0);
  });
});

describe("whose money pays a conversion's tax", () => {
  /** Single, 62 in 2027, plan 2027 to 2029, 40,000 a year, no returns, no inflation; 60,000 converted in 2027 and 2028. */
  const plan = (accounts: SimInput["accounts"], cashReserveCents = "0") =>
    buildSimInput({
      people: [{ birthYear: 1965, longevity: { mode: "fixed", age: 64 } }],
      accounts: [...accounts, account("ira", "pre_tax", "80000000", { type: "ira" }), account("roth", "roth", "0", { type: "roth" })],
      spending: { baseAnnualCents: "4000000" },
      cashReserveCents,
      rothConversions: [2027, 2028].map((year) => ({ year, personId: "p1" as const, amountCents: "6000000", dollars: "today" as const })),
      tax: ZERO_YIELDS,
    });
  const score = async (input: SimInput) => {
    const s = await pool(0).score(input, { from: 0, to: 1 });
    return { converted: s.convertedReal[0]!, years: s.convertingYears[0]!, fromPreTax: s.taxFromPreTaxYears[0]!, spend: s.spend[0]! };
  };

  it("a taxable account at basis that covers spending and tax: none; no other money at all: both years", async () => {
    const brk = (cents: string) => account("brk", "taxable", cents, { basisCents: cents, allocation: W(0, 0, 0, 10000) });
    expect(await score(plan([brk("100000000")]))).toEqual({ converted: 120000, years: 2, fromPreTax: 0, spend: 120000 });
    expect(await score(plan([]))).toEqual({ converted: 120000, years: 2, fromPreTax: 2, spend: 120000 });
    // 60,000: 2027's need of 40,000 and its tax (60,000 of income less 16,600: 43,400 taxable, 1,280 +
    // 12% of 30,600 = 4,952) leave 15,048, which 2028's 40,000 empties: only 2028 is paid from the IRA.
    expect(await score(plan([brk("6000000")]))).toEqual({ converted: 120000, years: 2, fromPreTax: 1, spend: 120000 });
  });

  it("the plan's cash reserve is not money to pay the tax with", async () => {
    expect((await score(plan([cashAccount("cash", "5000000")], "5000000"))).fromPreTax).toBe(2);
    expect((await score(plan([cashAccount("cash", "50000000")], "5000000"))).fromPreTax).toBe(0);
  });
});

describe("the ranges a pool refuses", () => {
  it("outside the run's effective paths, empty, reversed or fractional: RangeError; a historical run only whole", async () => {
    const p = pool(2);
    const input = fixture(500);
    for (const range of [{ from: -1, to: 5 }, { from: 0, to: 501 }, { from: 5, to: 5 }, { from: 6, to: 5 }, { from: 0.5, to: 5 }]) {
      await expect(p.score(input, range), JSON.stringify(range)).rejects.toBeInstanceOf(RangeError);
    }
    const historical = fixture(500, { kind: "historical", cohorts: "auto" });
    const paths = prepare(historical).paths;
    await expect(p.score(historical, { from: 0, to: paths - 1 })).rejects.toBeInstanceOf(RangeError);
    expect((await p.score(historical, { from: 0, to: paths })).success.length).toBe(paths);
  }, 60_000);
});
