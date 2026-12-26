import { describe, expect, it } from "vitest";
import { CASH_TOL } from "../constants.js";
import { ASSESS_MAX_CALLS, type AssessFn } from "../hooks.js";
import { AC, SP, YEAR_FLAG, YR } from "../loop.js";
import { ZERO_YIELDS, ac, runPath, runRealPath, sp, to, yr } from "../loopTestKit.js";
import { TREATMENT } from "../prepare.js";
import { ORDER } from "../strategies/prepare.js";
import { createSpendDecision } from "../strategies/types.js";
import { CH, CLIFF_NONE } from "../tax/charges/index.js";
import { TO } from "../tax/layout.js";
import { account, buildSimInput } from "../testing/simInput.js";
import { flatChargesInto, flatTaxInto } from "../testing/stubs.js";
import { type WithdrawalView, createEngineHooks, createWithdrawalPlanner, planWithdrawalsWith } from "./plan.js";

// Phase 5 step A4: the gross-up when `net` falls at the limit of the marketplace credit
// (docs/design/phase-5/charges.md §7, cases K1 to K6).

const LIMIT = 50000;
const JUMP = 15000;

/** §7.4's stub on one account: net(x) = x − need − 0.1x − (x > 50,000 ? 15,000 : 0), room = 50,000 − x. */
function stub(need: number): { assess: AssessFn; net: (x: number) => number; amounts: number[] } {
  const net = (x: number) => x - need - 0.1 * x - (x > LIMIT ? JUMP : 0);
  const amounts: number[] = [];
  return {
    net,
    amounts,
    assess: (w, out) => {
      amounts.push(w[0]!);
      out.net = net(w[0]!);
      out.cliffRoom = LIMIT - w[0]!;
    },
  };
}

const view = (total: number): WithdrawalView => ({
  accountCount: 1,
  treatment: [TREATMENT.pre_tax],
  owner: [0],
  available: [total],
  rmd: [0],
  preTaxPenaltyShare: [0],
  rothFree: [0, 0],
  alive: [1, 0],
  cpi: 1,
  yearFraction: 1,
  phase: 1,
  qualifiedMedical: 0,
  medicareMedical: 0,
  medicareOwner: -1,
  bracketTop: 0,
  strategies: { cashReserve: 0, orderPolicy: ORDER.default },
});

function plan(need: number, total: number, gross = Number.NaN, limit = ASSESS_MAX_CALLS) {
  const s = stub(need);
  const d = createSpendDecision();
  d.gross = gross;
  const w = new Float64Array(1);
  const converged = planWithdrawalsWith(createWithdrawalPlanner(1, limit), view(total), d, s.assess, w);
  return { x: w[0]!, net: s.net(w[0]!), converged, calls: s.amounts.length };
}

describe("§7.4 on the stub: 10% tax, 15,000 lost above 50,000 of income", () => {
  it("K1 need 40,000, 60,000 there: everything leaves the year 1,000 short, but 40,000 ÷ 0.9 = 44,444.44 pays it", () => {
    expect(stub(40000).net(60000)).toBeCloseTo(-1000, 9);
    const r = plan(40000, 60000);
    expect(r.x).toBeCloseTo(44444.44, 2);
    expect(Math.abs(r.net)).toBeLessThanOrEqual(CASH_TOL);
    expect(r.converged).toBe(true);
    expect(r.calls).toBeLessThanOrEqual(7);
  });

  it("K2 need 45,000, 80,000 there: the limit itself, 50,000, pays the year", () => {
    const r = plan(45000, 80000);
    expect(r.x).toBeCloseTo(50000, 1);
    expect(r.x).toBeLessThanOrEqual(50000);
    expect(r.x).toBeGreaterThanOrEqual(49999.99);
    expect(Math.abs(r.net)).toBeLessThanOrEqual(CASH_TOL);
    expect(r.converged).toBe(true);
  });

  it("K3 need 46,000, 80,000 there: 1,000 short at the limit, so past it: 61,000 ÷ 0.9 = 67,777.78", () => {
    const r = plan(46000, 80000);
    expect(r.x).toBeCloseTo(67777.78, 2);
    expect(r.converged).toBe(true);
  });

  it("K4 need 46,000, 60,000 there: no amount pays the year; everything is taken, 7,000 short", () => {
    const r = plan(46000, 60000);
    expect(r.x).toBe(60000);
    expect(r.net).toBeCloseTo(-7000, 9);
    expect(r.converged).toBe(true);
  });

  it("a gross year tops up below the limit too; one that starts past it has no limit ahead", () => {
    // The rule releases 20,000 (net −22,000 on a need of 40,000): K1's amount.
    expect(plan(40000, 60000, 20000).x).toBeCloseTo(44444.44, 2);
    // It releases 55,000 (net −5,500): 0.9x = 55,000 is 61,111.11.
    const past = plan(40000, 80000, 55000);
    expect(past.x).toBeCloseTo(61111.11, 2);
    expect(past.converged).toBe(true);
    // It releases 52,000 and that pays the year: a surplus, and converged.
    expect(plan(20000, 80000, 52000)).toMatchObject({ x: 52000, converged: true });
  });

  it("without a limit the calls are the ones of before; out of calls the hook says so and keeps a funded amount", () => {
    const d = createSpendDecision();
    const w = new Float64Array(1);
    let calls = 0;
    const flat: AssessFn = (x, out) => {
      calls++;
      out.net = 0.9 * x[0]! - 40000;
      out.cliffRoom = CLIFF_NONE;
    };
    expect(planWithdrawalsWith(createWithdrawalPlanner(1), view(60000), d, flat, w)).toBe(true);
    expect(calls).toBe(4); // 0, everything, the raw shortfall, the root
    expect(planWithdrawalsWith(createWithdrawalPlanner(1, 2), view(60000), d, flat, w)).toBe(false);
    expect(w[0]).toBe(60000);
  });

  it("a root on an upward jump: the bracket closes on it, the amount just past the jump, converged", () => {
    // Below 30,000 of income no credit: 12,000 more to pay. net(30,000⁻) = 30,000 − 25,000 − 12,000 =
    // −7,000 and net(30,000) = 5,000: the smallest amount that pays the year is 30,000, with 5,000 over.
    const d = createSpendDecision();
    const w = new Float64Array(1);
    let calls = 0;
    const assess: AssessFn = (x, out) => {
      calls++;
      out.net = x[0]! - 25000 - (x[0]! < 30000 ? 12000 : 0);
      out.cliffRoom = CLIFF_NONE;
    };
    expect(planWithdrawalsWith(createWithdrawalPlanner(1), view(900000), d, assess, w)).toBe(true);
    expect(w[0]).toBeGreaterThanOrEqual(30000);
    expect(w[0]! - 30000).toBeLessThanOrEqual(CASH_TOL / 2);
    expect(calls).toBeLessThanOrEqual(ASSESS_MAX_CALLS);
  });

  it("K1 to K4 through the loop: the same amounts, and no year is flagged", () => {
    const run = (need: number, total: number) => {
      const input = buildSimInput({
        people: [{ birthYear: 1962, longevity: { mode: "fixed", age: 65 } }],
        accounts: [account("ira", "pre_tax", String(total * 100))],
        spending: { baseAnnualCents: String(need * 100) },
        tax: ZERO_YIELDS,
      });
      // Federal tax 0; 10% of income as state tax and a 15,000 premium that the credit pays to 50,000.
      return runPath(input, { hooks: createEngineHooks(), tax: { federalTaxInto: flatTaxInto(0, 0), chargesInto: flatChargesInto(0.1, LIMIT, JUMP) } }).detail;
    };
    const cases = [[40000, 60000, 44444.44, 0], [45000, 80000, 50000, 0], [46000, 80000, 67777.78, 0], [46000, 60000, 60000, 7000]] as const;
    for (const [need, total, x, shortfall] of cases) {
      const d = run(need, total);
      expect(ac(d, 0, 0, AC.WITHDRAWAL)).toBeCloseTo(x, 1);
      expect(sp(d, 0, SP.SHORTFALL)).toBeCloseTo(shortfall, 2);
      expect(yr(d, 0, YR.FLAGS) & YEAR_FLAG.NOT_CONVERGED).toBe(0);
    }
  });
});

describe("§7.4 end to end: single, 62, Colorado, 2027, a pre-tax account, benchmark and plan 1,100 a month", () => {
  // Guideline 15,960, limit 63,840; no penalty past 59½. The rating age is the age on 1 January, 61.
  const year = (need: number, total: number) => {
    const input = buildSimInput({
      people: [{ birthYear: 1965, birthMonth: 1, longevity: { mode: "fixed", age: 62 } }],
      accounts: [account("ira", "pre_tax", String(total * 100))],
      spending: {
        baseAnnualCents: String(need * 100),
        healthcare: [
          {
            personId: "p1",
            preMedicareAnnualCents: "0",
            preMedicareFrom: "2027-01",
            medicareFrom: "2030-01",
            medicareAnnualCents: "0",
            realGrowthBp: 0,
            inBase: false,
            medicarePartD: true,
            marketplace: { benchmarkMonthlyCents: "110000", enrolledMonthlyCents: "110000", quotedAtAge: 61 },
          },
        ],
      },
      tax: ZERO_YIELDS,
      charges: {},
    });
    const { detail } = runRealPath(input, { hooks: createEngineHooks() });
    return { d: detail, x: ac(detail, 0, 0, AC.WITHDRAWAL), ch: (slot: number) => detail.charges[slot]! };
  };

  it("K5 need 50,000 of 64,500: 62,639.03, below the limit, where everything would leave the year 5,238.80 short", () => {
    const { d, x, ch } = year(50000, 64500);
    expect(x).toBeCloseTo(62639.03, 1);
    expect(to(d, 0, TO.TOTAL)).toBeCloseTo(5268.68, 1);
    expect(ch(CH.STATE_TAX)).toBeCloseTo(968.64, 1);
    expect(ch(CH.PREMIUM) - ch(CH.CREDIT)).toBeCloseTo(6401.71, 1);
    expect(ch(CH.CREDIT)).toBeCloseTo(6798.29, 1);
    expect(sp(d, 0, SP.SHORTFALL)).toBe(0);
    expect(yr(d, 0, YR.FLAGS)).toBe(0);
  });

  it("K6 need 60,000 of 200,000: past the limit, 84,589.84, with the whole premium", () => {
    const { d, x, ch } = year(60000, 200000);
    expect(x).toBeCloseTo(84589.84, 2);
    expect(to(d, 0, TO.TOTAL)).toBeCloseTo(9499.26, 2);
    expect(ch(CH.STATE_TAX)).toBeCloseTo(1890.57, 2);
    expect([ch(CH.PREMIUM), ch(CH.CREDIT)]).toEqual([13200, 0]);
    expect(yr(d, 0, YR.FLAGS)).toBe(0);
  });
});

describe("Colorado's step at 300,000 of AGI (charges.md §7.4, K7 to K9): couple of 67 and 66, all in one IRA, 2027", () => {
  // No other income, so AGI = the withdrawal x. Standard deduction 33,200 + 2 × 1,700 = 36,600; the
  // senior deduction is gone at 250,000. Federal, in the 24% bracket (from 218,250 of taxable income,
  // where the tax is 2,560 + 78,450 × 12% + 114,200 × 22% = 37,098): 37,098 + 0.24 (x − 254,850).
  // Colorado: the IRA's owner subtracts 24,000, so x − 60,600 is taxed: 4,075 + 0.044 (x − 160,600).
  // K7: x − 241,300 − both = 0 gives 0.716 x = 214,242.60, x = 299,221.51 (federal 47,747.16,
  // Colorado 10,174.35). Above 300,000 the standard deduction less 2,000, 34,600, is added back:
  // 34,600 × 4.4% = 1,522.40 more tax.
  const year = (need: number, total: number) => {
    const input = buildSimInput({
      people: [
        { birthYear: 1960, birthMonth: 1, longevity: { mode: "fixed", age: 67 } },
        { birthYear: 1961, birthMonth: 1, longevity: { mode: "fixed", age: 66 } },
      ],
      accounts: [account("ira", "pre_tax", String(total * 100))],
      spending: { baseAnnualCents: String(need * 100) },
      tax: ZERO_YIELDS,
      charges: { irmaa: false, aca: "off", stateTax: true },
    });
    const { detail } = runRealPath(input, { hooks: createEngineHooks() });
    return { d: detail, x: ac(detail, 0, 0, AC.WITHDRAWAL), state: detail.charges[CH.STATE_TAX]!, addback: detail.charges[CH.STATE_ADDITIONS]! };
  };

  it("K7 a need of 241,300 takes 299,221.51 whatever the account holds above it, and no year is short", () => {
    const xs = [299999, 300025, 300500, 301000, 301325, 301500, 2000000].map((total) => {
      const { d, x, addback } = year(241300, total);
      expect(sp(d, 0, SP.SHORTFALL), `IRA ${total}`).toBe(0);
      expect(yr(d, 0, YR.FLAGS), `IRA ${total}`).toBe(0);
      expect(addback, `IRA ${total}`).toBe(0);
      return x;
    });
    for (const x of xs) expect(x).toBeCloseTo(299221.51, 1);
  });

  it("K8 the step itself: past it the state tax is 1,522.40 higher for the same income", () => {
    const at = year(1000000, 300000);
    const past = year(1000000, 300001);
    expect([at.addback, past.addback]).toEqual([0, 34600]);
    expect(past.state - at.state).toBeCloseTo(1522.4 + 0.044, 6);
  });

  it("K9 a need that 300,000 cannot pay goes past the step, and a year nothing pays takes everything", () => {
    const { d, x, addback } = year(242500, 2000000);
    expect(x).toBeGreaterThan(302000);
    expect(addback).toBe(34600);
    expect(sp(d, 0, SP.SHORTFALL)).toBe(0);
    const short = year(260000, 301000);
    expect(short.x).toBe(301000);
    expect(sp(short.d, 0, SP.SHORTFALL)).toBeGreaterThan(0);
  });
});

describe("two income steps between nothing and the amount: each segment is tried from below", () => {
  // net(x) = 0.9x − need − 5,000 past 30,000 − 15,000 past 50,000.
  const assessOf = (need: number): AssessFn => (w, out) => {
    const x = w[0]!;
    out.net = 0.9 * x - need - (x > 30000 ? 5000 : 0) - (x > LIMIT ? JUMP : 0);
    out.cliffRoom = LIMIT - x;
    out.charges[CH.STATE_ADDBACK_ROOM] = 30000 - x;
  };
  const amount = (need: number, total: number) => {
    const w = new Float64Array(1);
    expect(planWithdrawalsWith(createWithdrawalPlanner(1), view(total), createSpendDecision(), assessOf(need), w)).toBe(true);
    return w[0]!;
  };
  it.each([
    // below both: 26,000 ÷ 0.9; between: 32,000 + 5,000 = 37,000 ÷ 0.9 (27,000 is all that 30,000 leaves);
    // past both: (42,000 + 20,000) ÷ 0.9 (40,000 is all that 50,000 leaves).
    [26000, 200000, 28888.89],
    [26000, 32000, 28888.89],
    [32000, 200000, 41111.11],
    [32000, 52000, 41111.11],
    [42000, 200000, 68888.89],
    [42000, 60000, 60000],
  ])("need %d of %d takes %d", (need, total, x) => {
    expect(amount(need, total)).toBeCloseTo(x, 1);
  });
});

describe("income that falls through the poverty line as more is sold at a loss (charges.md §7.4, K10)", () => {
  // Income 20,000 − x/2, the line at 16,000: past x = 8,000 the credit, 12,000, is gone.
  // net(x) = 0.9x − need − (x > 8,000 ? 12,000 : 0).
  const assessOf = (need: number): AssessFn => (w, out) => {
    const x = w[0]!;
    out.net = 0.9 * x - need - (x > 8000 ? 12000 : 0);
    out.cliffRoom = CLIFF_NONE;
    out.charges[CH.POVERTY_ROOM] = 20000 - x / 2 - 16000;
  };
  it.each([
    // Below the step: 7,000 ÷ 0.9, whether everything would pay the year or leave it short.
    [7000, 30000, 7777.78],
    [7000, 20000, 7777.78],
    // 8,000 leaves 7,200, which is not 7,500, so past it: 19,500 ÷ 0.9.
    [7500, 30000, 21666.67],
  ])("need %d of %d takes %d", (need, total, x) => {
    const w = new Float64Array(1);
    expect(planWithdrawalsWith(createWithdrawalPlanner(1), view(total), createSpendDecision(), assessOf(need), w)).toBe(true);
    expect(w[0]).toBeCloseTo(x, 1);
  });
});

describe("income that is above the poverty line only between two amounts (charges.md §7.4, K11)", () => {
  // Gains first, then losses: income 10,000 + x/2 up to x = 20,000, then 20,000 − (x − 20,000)/2. The
  // line at 16,000 is passed upward at x = 12,000 and downward at 28,000; outside, the credit, 12,000, is
  // gone. net(x) = 0.9x − need − (outside ? 12,000 : 0).
  const assessOf = (need: number): AssessFn => (w, out) => {
    const x = w[0]!;
    const room = (x <= 20000 ? 10000 + x / 2 : 20000 - (x - 20000) / 2) - 16000;
    out.net = 0.9 * x - need - (room < 0 ? 12000 : 0);
    out.cliffRoom = CLIFF_NONE;
    out.charges[CH.POVERTY_ROOM] = room;
  };
  it.each([
    // Inside: 18,000 ÷ 0.9 and 25,000 ÷ 0.9. Everything, 38,000, leaves the second year 2,800 short.
    [18000, 100000, 20000],
    [25000, 38000, 27777.78],
    // 9,000 ÷ 0.9 = 10,000 is still below the line, so the credit's start, 12,000 (with 1,800 over).
    [9000, 100000, 12000],
    // 28,000 leaves 25,200, which is not 26,000, so past it: 38,000 ÷ 0.9.
    [26000, 100000, 42222.22],
  ])("need %d of %d takes %d", (need, total, x) => {
    const w = new Float64Array(1);
    expect(planWithdrawalsWith(createWithdrawalPlanner(1), view(total), createSpendDecision(), assessOf(need), w)).toBe(true);
    expect(w[0]).toBeCloseTo(x, 1);
  });
});
