import {
  type ClassWeights,
  type ReturnModelConfigInput,
  SimInput,
  type SimInputAccount,
  type SimInputContribution,
  type SimInputConversion,
  type SimInputIncome,
  type StrategyConfigInput,
  chargesOff,
} from "@meridian/shared";
import { describe, expect, it } from "vitest";
import { assessInto } from "../assess.js";
import { CASH_TOL } from "../constants.js";
import { ASSESS_MAX_CALLS, type EngineHooks, TAX_FUNCTIONS, createAssessment } from "../hooks.js";
import { AC, AC_REC, SP, SP_REC, YEAR_FLAG, YR, YR_REC, createPathDetail, simulatePath } from "../loop.js";
import { W, fixedModel } from "../loopTestKit.js";
import { prepare, validateInput } from "../prepare.js";
import { type PathState, createPathState } from "../state.js";
import { decideSpending } from "../strategies/decide.js";
import { account, buildSimInput, cashAccount, incomeStream } from "../testing/simInput.js";
import { CLIFF_NONE, CT, chargeOffset } from "../tax/charges/index.js";
import { TO, TR, WN, taxOffset } from "../tax/layout.js";
import { fixedSocialSecurity } from "../testing/stubs.js";
import { createPlanWithdrawals } from "./plan.js";
import { buildTiers, createWithdrawalTiers, fill } from "./tiers.js";

// Build step 19: WD-19 (the solver's cost and contract), WD-20 (net increasing along the order)
// and WD-21 (the cash identity) on seeded random household-years, against the real tax function
// (strategies-outputs-web §3.7 and §7.2; seams F4, C27). Every household runs the production hooks
// and `TAX_FUNCTIONS` through the loop; Social Security is a random stated amount
// (`fixedSocialSecurity`).
//
// The households: one or two people aged 50 to 92, every account kind (cash, a joint taxable
// account, pre-tax IRAs and 401(k)s, Roth accounts with and without an entered basis, HSAs), cash
// reserves, wages until a retirement inside the plan, employee contributions, pensions, rental
// income, goals, healthcare in and out of base, long-term care, Roth conversions, all five
// strategies, first years of 1 to 12 months, the yields of the tax-drag file or none, payroll tax
// on or off, both rebalancing modes, fixed returns that move. Plans run 1 to 4 years.

/** mulberry32: the test's own seeded generator (not the engine's). */
function generator(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MIXES: readonly ClassWeights[] = [W(6000, 0, 4000, 0), W(10000, 0, 0, 0), W(5000, 2000, 2000, 500, 300, 200), W(0, 0, 10000, 0), W(3000, 1000, 3000, 3000), W(2000, 0, 2000, 6000)];
const month = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

interface Household {
  readonly input: SimInput;
  readonly ss: number[];
}

function household(h: number): Household {
  const rnd = generator(0x19190000 + h);
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const chance = (p: number) => rnd() < p;
  const cents = (dollars: number) => String(Math.round(dollars * 100));

  const startYear = pick([2026, 2027]);
  const startMonth = chance(0.25) ? int(2, 12) : 1;
  const planStart = month(startYear, startMonth);
  const ids = ["p1", "p2"] as const;
  const P = chance(0.5) ? 2 : 1;
  const ages = Array.from({ length: P }, () => int(50, 92));
  const lives = ages.map((age) => age + int(0, 3));
  const lastYear = Math.max(...ages.map((age, i) => startYear - age + lives[i]!));
  const people = ages.map((age, i) => {
    const working = age < 70 && chance(0.25);
    return {
      birthYear: startYear - age,
      birthMonth: int(1, 12),
      retirementMonth: working ? month(startYear + int(0, lastYear - startYear), int(1, 12)) : month(startYear - int(0, 10), int(1, 12)),
      longevity: { mode: "fixed", age: lives[i]! } as const,
    };
  });
  const firstRetire = people.map((p) => p.retirementMonth).sort()[0]!;

  const accounts: SimInputAccount[] = [];
  if (chance(0.7)) accounts.push(cashAccount("cash", cents(int(0, 100) * 1000)));
  if (chance(0.6)) {
    const balance = int(0, 800) * 1000;
    accounts.push(account("joint", "taxable", cents(balance), { allocation: pick(MIXES), basisCents: cents(balance * rnd() * 1.3) }));
  }
  people.forEach((_, i) => {
    const owner = ids[i]!;
    if (chance(0.8)) accounts.push(account(`pre${i}`, "pre_tax", cents(int(0, 1500) * 1000), { owner, type: pick(["401k", "ira"] as const), allocation: pick(MIXES) }));
    if (chance(0.6)) {
      const balance = int(0, 400) * 1000;
      accounts.push(account(`roth${i}`, "roth", cents(balance), { owner, type: "roth", allocation: pick(MIXES), ...(chance(0.6) ? { rothContributionBasisCents: cents(balance * rnd()) } : {}) }));
    }
    if (chance(0.3)) accounts.push(account(`hsa${i}`, "hsa", cents(int(0, 60) * 1000), { owner, type: "hsa", allocation: pick(MIXES) }));
  });

  const incomes: SimInputIncome[] = [];
  const contributions: SimInputContribution[] = [];
  people.forEach((p, i) => {
    const personId = ids[i]!;
    if (p.retirementMonth > planStart) {
      const annual = int(30, 200) * 1000;
      incomes.push(incomeStream(`salary${i}`, "salary", cents(annual), planStart, { personId, endMonth: p.retirementMonth }));
      const pre = accounts.find((a) => a.id === `pre${i}`);
      if (pre !== undefined && chance(0.6)) {
        contributions.push({ accountId: pre.id, employeeAnnualCents: cents(int(0, 25) * 1000), employerAnnualCents: cents(int(0, 8) * 1000), scaleWith: personId, salaryBasisCents: cents(annual), endMonth: p.retirementMonth });
      }
    }
    if (chance(0.35)) {
      incomes.push(
        incomeStream(`pension${i}`, pick(["pension", "annuity"] as const), cents(int(5, 40) * 1000), month(startYear + int(-5, 2), int(1, 12)), {
          personId,
          dollars: pick(["today", "nominal"] as const),
          cola: pick([{ mode: "none" as const }, { mode: "cpi" as const }]),
          taxableBp: pick([10000, 10000, 6000]),
        }),
      );
    }
  });
  if (chance(0.15)) incomes.push(incomeStream("rental", "rental", cents(int(5, 30) * 1000), planStart, { taxableBp: 10000 }));

  const conversions: SimInputConversion[] = [];
  people.forEach((_, i) => {
    if (accounts.some((a) => a.id === `roth${i}`) && accounts.some((a) => a.id === `pre${i}`) && chance(0.25)) {
      conversions.push({ year: startYear + int(0, lastYear - startYear), personId: ids[i]!, amountCents: cents(int(5, 80) * 1000), dollars: "nominal" });
    }
  });

  const base = int(20, 200) * 1000;
  const strategies: StrategyConfigInput[] = [{ kind: "constant_dollar" }, { kind: "fixed_percentage", rateBp: int(300, 600) }, { kind: "guardrails" }, { kind: "vpw" }, { kind: "floor_ceiling" }];
  const models: ReturnModelConfigInput[] = [
    fixedModel([0, 0, 0, 0]),
    fixedModel([rnd() * 0.3 - 0.1, rnd() * 0.12 - 0.03, rnd() * 0.06, rnd() * 0.06 - 0.01], [rnd() * 0.3 - 0.15, rnd() * 0.1, rnd() * 0.05, rnd() * 0.05]),
  ];
  const input = buildSimInput({
    startYear,
    startMonth,
    people,
    accounts: accounts.length > 0 ? accounts : [cashAccount("cash", "0")],
    incomes,
    contributions,
    rothConversions: conversions,
    spending: {
      baseAnnualCents: cents(base),
      essentialAnnualCents: cents(base * rnd()),
      startMonth: firstRetire > planStart ? firstRetire : planStart,
      survivorBp: int(5000, 10000),
      goals: chance(0.3) ? [{ id: "g", name: "goal", year: startYear + int(0, lastYear - startYear), amountCents: cents(int(5, 60) * 1000), dollars: "today" }] : [],
      healthcare: chance(0.4)
        ? people.map((_, i) => ({ personId: ids[i]!, preMedicareAnnualCents: cents(int(2, 15) * 1000), preMedicareFrom: planStart, medicareFrom: planStart, medicareAnnualCents: cents(int(2, 8) * 1000), realGrowthBp: 0, inBase: chance(0.5), medicarePartD: true }))
        : [],
      longTermCare: chance(0.1) ? [{ personId: "p1", reserveCents: cents(int(20, 100) * 1000), lastYears: int(1, 2) }] : [],
    },
    strategy: pick(strategies),
    cashReserveCents: chance(0.4) ? cents(int(0, 50) * 1000) : "0",
    returnModel: pick(models),
    portfolio: { taxableRebalance: pick(["full", "flows_only"] as const) },
    tax: {
      includePayrollTax: chance(0.5),
      ...(chance(0.5) ? {} : { taxDrag: { us_stock: { dividendYieldBp: 0 }, intl_stock: { dividendYieldBp: 0 }, real_estate: { dividendYieldBp: 0 }, other: { dividendYieldBp: 0 }, bonds: { interestSpreadBp: 0 } } }),
      ...(chance(0.15) ? { capLossCarryInCents: cents(int(1, 30) * 1000) } : {}),
    },
    state: pick(["CO", "CA"]),
  });
  return { input, ss: [chance(0.6) ? int(0, 50) * 1000 : 0, chance(0.6) ? int(0, 30) * 1000 : 0] };
}

/**
 * Household `h` with every charge on (IRMAA, the marketplace, Colorado's income tax), from its own
 * generator so that `household(h)` stays as it is: Medicare from the month of 65, a marketplace
 * quote for most people before that, returns of the two years before the plan, other members.
 */
function chargedHousehold(h: number): Household {
  const { input, ss } = household(h);
  const rnd = generator(0x7a110000 + h);
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const start = input.plan.startMonth;
  const people = input.household.people;
  const charged = {
    ...input,
    household: {
      ...input.household,
      otherMembers: int(0, 3) === 0 ? int(1, 3) : 0,
      priorMagi: [2, 1].map((back) => ({ year: input.plan.startYear - back, filingStatus: people.length === 2 ? "married_joint" : "single", magiCents: String(int(20, 400) * 100000) })),
    },
    spending: {
      ...input.spending,
      healthcare: people.map((p) => {
        const turns65 = month(p.birthYear + 65, p.birthMonth);
        const medicareFrom = turns65 > start ? turns65 : start;
        const benchmark = int(700, 1600);
        return {
          personId: p.id,
          preMedicareAnnualCents: "0",
          preMedicareFrom: p.retirementMonth > start ? p.retirementMonth : start,
          medicareFrom,
          medicareAnnualCents: String(int(2, 8) * 100000),
          realGrowthBp: 0,
          inBase: false,
          medicarePartD: rnd() < 0.8,
          ...(rnd() < 0.85 ? { marketplace: { benchmarkMonthlyCents: String(benchmark * 100), enrolledMonthlyCents: String(Math.round(benchmark * (0.7 + 0.5 * rnd())) * 100), quotedAtAge: Math.min(64, Math.max(21, input.plan.startYear - p.birthYear)) } } : {}),
        };
      }),
    },
    settings: { ...input.settings, charges: { ...chargesOff(), irmaa: true, aca: rnd() < 0.8 ? "current_law" : "enhanced_restored", stateTax: true } },
  };
  return { input: SimInput.parse(charged), ss };
}

/** The most calls a year with charges off may use, as in version 1 (the hook's limit is higher for the jumps that charges bring). */
const SMOOTH_MAX_CALLS = 24;

interface Sweep {
  years: number;
  drawdownYears: number;
  calls: number[];
  /** Years whose withdrawal came from the solver (more than the two bracketing calls). */
  solved: number;
  contractFailures: string[];
  identityRows: number;
  identityFailures: string[];
  monotoneYears: number;
  monotoneFailures: string[];
  gross: number;
  topUps: number;
  short: number;
  surplus: number;
  /** Years with a charge beside the federal tax. */
  charged: number;
  /** Charged years: the hook out of calls; short years probed; short years that some sampled amount would have paid. */
  notConverged: number;
  shortProbed: number;
  unfunded: string[];
}

/**
 * Runs household `h` through the loop with the production hooks and `TAX_FUNCTIONS`; checks every
 * year (WD-19, WD-21) and, while `sweep.monotoneYears < monotoneWanted`, probes net along the
 * order at 50 points of each year with something to take (WD-20).
 */
function runHousehold(h: number, sweep: Sweep, monotoneWanted: number, charged = false): void {
  const { input, ss } = charged ? chargedHousehold(h) : household(h);
  expect(validateInput(input), `household ${h}`).toEqual([]);
  const run = prepare(input);
  const A = run.accountCount;
  const planner = createPlanWithdrawals();
  const tiers = createWithdrawalTiers(A);
  const wProbe = new Float64Array(A);
  const out = createAssessment();
  let ps: PathState | null = null;
  const hooks: EngineHooks = {
    decideSpending,
    planWithdrawals(view, decision, assess, w) {
      if (sweep.monotoneYears < monotoneWanted && ps !== null) {
        buildTiers(view, tiers);
        const total = tiers.total;
        if (total > 1) {
          sweep.monotoneYears++;
          // net(x) along the order, uncounted (assessInto is assess without the call counter).
          const net = (x: number) => {
            fill(tiers, x, wProbe);
            assessInto(ps!, wProbe, true, out);
            return out.net;
          };
          for (let k = 0; k < 50; k++) {
            const x = ((total - 1) * k) / 49;
            const a = net(x);
            const b = net(x + 1);
            if (!(b > a)) sweep.monotoneFailures.push(`household ${h} year ${view.t}: net(${x + 1}) = ${b} ≤ net(${x}) = ${a}`);
          }
        }
      }
      const converged = planner(view, decision, assess, w);
      if (charged && ps !== null) {
        assessInto(ps, w, true, out);
        if (!converged) sweep.notConverged++;
        if (out.net < -CASH_TOL) {
          // Everything was taken and the year is short: no amount of 200 along the order may pay it.
          sweep.shortProbed++;
          buildTiers(view, tiers);
          for (let k = 0; k < 200; k++) {
            const x = (tiers.total * k) / 200;
            fill(tiers, x, wProbe);
            assessInto(ps, wProbe, true, out);
            if (out.net >= 0) {
              sweep.unfunded.push(`household ${h} year ${view.t}: ${x} of ${tiers.total} leaves ${out.net}`);
              break;
            }
          }
        }
      }
      return converged;
    },
  };
  ps = createPathState(run, hooks, { ...TAX_FUNCTIONS, socialSecurityYear: fixedSocialSecurity(ss) });
  const detail = createPathDetail(run);
  simulatePath(ps, 0, detail);
  for (let t = 0; t < detail.rows; t++) {
    const y = (slot: number) => detail.year[t * YR_REC + slot]!;
    const s = (slot: number) => detail.spending[t * SP_REC + slot]!;
    let available = 0;
    for (let a = 0; a < A; a++) available += detail.account[(t * A + a) * AC_REC + AC.AVAILABLE]!;
    const where = `household ${h}, plan year ${t}`;
    sweep.years++;
    const calls = y(YR.ASSESS_CALLS);
    sweep.calls.push(calls);
    if (calls > 2) sweep.solved++;
    // WD-19: within the limit, and the year ends converged, at the rule's withdrawal with net ≥ 0,
    // with nothing withdrawn and net ≥ 0, or with everything drawn.
    const net = y(YR.NET);
    const taken = y(YR.WITHDRAWAL_TOTAL);
    const gross = s(SP.GROSS);
    const isGross = !Number.isNaN(gross);
    let wd = 0;
    if (isGross) {
      sweep.gross++;
      const rule = gross * y(YR.YEAR_FRACTION) + s(SP.LUMP) - y(YR.RMD_TOTAL);
      wd = rule > 0 ? Math.min(rule, available) : 0;
      if (taken > wd + CASH_TOL) sweep.topUps++;
    }
    const converged = Math.abs(net) <= CASH_TOL;
    const atRule = net >= -CASH_TOL && taken <= (isGross ? wd : 0) + CASH_TOL;
    const everything = taken >= available - CASH_TOL;
    if (everything && net < -CASH_TOL) sweep.short++;
    if (atRule && net > CASH_TOL) sweep.surplus++;
    if (y(YR.OTHER_CHARGES) > 0) sweep.charged++;
    // With charges on, a year can end with a surplus above a jump of the credit (charges.md §7.1).
    if (!charged && (calls > SMOOTH_MAX_CALLS || !(converged || atRule || everything))) sweep.contractFailures.push(`${where}: calls ${calls}, net ${net}, taken ${taken}, wd ${wd}, available ${available}`);
    if (!charged && (y(YR.FLAGS) & YEAR_FLAG.NOT_CONVERGED) !== 0) sweep.contractFailures.push(`${where}: not converged`);
    // WD-21: income + withdrawals = tax + contributions + payroll tax + funded + surplus (drawdown rows, C52).
    if (y(YR.PHASE) === 1) {
      sweep.drawdownYears++;
      if ((y(YR.FLAGS) & YEAR_FLAG.UNPAID_TAX) === 0) {
        sweep.identityRows++;
        // With the first drawdown year's months before spending.startMonth (engine-01): their tax
        // (TAX_BASELINE) and take-home (PRE_START_CASH) stay out of the year's cash.
        const sources = y(YR.CASH_INCOME) + y(YR.RMD_TOTAL) + taken;
        const uses = y(YR.TAX) - y(YR.TAX_BASELINE) + y(YR.OTHER_CHARGES) - y(YR.CHARGES_BASELINE) + y(YR.EMPLOYEE) + y(YR.PAYROLL) + s(SP.FUNDED) + s(SP.SURPLUS) + y(YR.PRE_START_CASH);
        if (!(Math.abs(sources - uses) <= CASH_TOL)) sweep.identityFailures.push(`${where}: sources ${sources} against uses ${uses}`);
      }
    }
  }
}

function newSweep(): Sweep {
  return { years: 0, drawdownYears: 0, calls: [], solved: 0, contractFailures: [], identityRows: 0, identityFailures: [], monotoneYears: 0, monotoneFailures: [], gross: 0, topUps: 0, short: 0, surplus: 0, charged: 0, notConverged: 0, shortProbed: 0, unfunded: [] };
}

let sweptCharged: Sweep | null = null;
/** 2,000 household-years with every charge on. */
function theChargedSweep(): Sweep {
  if (sweptCharged === null) {
    const sweep = newSweep();
    for (let h = 0; sweep.years < 2000; h++) runHousehold(h, sweep, 0, true);
    sweptCharged = sweep;
  }
  return sweptCharged;
}

/**
 * Household `h` of the charged sweep with a conversion rule that fills to random ceilings, in years
 * its people may be past their first RMD; everyone with a pre-tax account gets a Roth account.
 */
function convertingHousehold(h: number): Household {
  const { input, ss } = chargedHousehold(h);
  const rnd = generator(0x5a550000 + h);
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const tierAlone = rnd() < 0.15;
  const roths = input.household.people
    .filter((p) => input.accounts.some((a) => a.bucket === "pre_tax" && a.owner === p.id) && !input.accounts.some((a) => a.bucket === "roth" && a.owner === p.id))
    .map((p) => account(`new-roth-${p.id}`, "roth", "0", { owner: p.id, type: "roth", synthetic: true }));
  const converting = {
    ...input,
    accounts: [...input.accounts, ...roths],
    rothConversions: [],
    settings: {
      ...input.settings,
      conversions: {
        kind: "fill",
        ...(tierAlone ? {} : { bracket: int(0, 5) }),
        ...(tierAlone || rnd() < 0.4 ? { irmaaTier: int(0, 3) } : {}),
        underAcaLimit: rnd() < 0.4,
        shareBp: rnd() < 0.6 ? 10000 : int(1000, 10000),
        window: { fromYear: input.plan.startYear, lastAge: rnd() < 0.5 ? 90 : 74 },
      },
    },
  };
  return { input: SimInput.parse(converting), ss };
}

/**
 * Household `h` of the charged sweep in Colorado, spending enough that its income lands around the
 * state's steps (75,000, 95,000 and 300,000 of AGI) as well as around the credit's limit.
 */
function steppedHousehold(h: number): Household {
  const { input, ss } = chargedHousehold(h);
  const rnd = generator(0x57e90000 + h);
  const base = rnd() < 0.5 ? 40000 + 60000 * rnd() : 180000 + 100000 * rnd();
  const stepped = {
    ...input,
    household: { ...input.household, state: "CO" },
    spending: { ...input.spending, baseAnnualCents: String(Math.round(base * 100)), essentialAnnualCents: String(Math.round(base * 50)) },
  };
  return { input: SimInput.parse(stepped), ss };
}

interface StepSweep {
  years: number;
  /** Years whose withdrawal goes beyond the rule's own (or beyond 0), and those of them that took it past an income step. */
  solved: number;
  crossed: number;
  short: number;
  /** Years in which one of 400 smaller amounts along the order pays the year. */
  failures: string[];
  calls: number[];
}

let sweptSteps: StepSweep | null = null;
/** 4,000 household-years: every solved or short year held against 400 smaller amounts along the order. */
function theStepSweep(): StepSweep {
  if (sweptSteps !== null) return sweptSteps;
  const sweep: StepSweep = { years: 0, solved: 0, crossed: 0, short: 0, failures: [], calls: [] };
  for (let h = 0; sweep.years < 4000; h++) {
    const { input, ss } = steppedHousehold(h);
    expect(validateInput(input), `household ${h}`).toEqual([]);
    const run = prepare(input);
    const planner = createPlanWithdrawals();
    const tiers = createWithdrawalTiers(run.accountCount);
    const probe = new Float64Array(run.accountCount);
    const out = createAssessment();
    let ps: PathState | null = null;
    const hooks: EngineHooks = {
      decideSpending,
      planWithdrawals(view, decision, assess, w) {
        const before = ps!.calls;
        const converged = planner(view, decision, assess, w);
        sweep.years++;
        sweep.calls.push(ps!.calls - before);
        const taken = w.reduce((a, b) => a + b, 0);
        let rule = 0;
        if (!Number.isNaN(decision.gross)) rule = decision.gross * view.yearFraction + decision.lump - view.rmd.reduce((a, b) => a + b, 0);
        const from = Math.max(0, rule);
        assessInto(ps!, w, true, out);
        const short = out.net < -CASH_TOL;
        const agi = out.taxResult[TO.AGI]! / view.yearFraction;
        if (!converged) sweep.failures.push(`household ${h} year ${view.t}: not converged`);
        if (taken <= from + 1) return converged;
        sweep.solved++;
        if (short) sweep.short++;
        buildTiers(view, tiers);
        for (let k = 0; k < 400; k++) {
          const x = from + ((taken - 1 - from) * k) / 399;
          fill(tiers, x, probe);
          assessInto(ps!, probe, true, out);
          if (k === 0 && [75000, 95000, 300000].some((s) => out.taxResult[TO.AGI]! / view.yearFraction <= s && agi > s)) sweep.crossed++;
          if (out.net >= 0) {
            sweep.failures.push(`household ${h} year ${view.t}: took ${taken}${short ? " and is short" : ""}, but ${x} leaves ${out.net}`);
            break;
          }
        }
        return converged;
      },
    };
    ps = createPathState(run, hooks, { ...TAX_FUNCTIONS, socialSecurityYear: fixedSocialSecurity(ss) });
    simulatePath(ps, 0, createPathDetail(run));
  }
  return (sweptSteps = sweep);
}

interface FillSweep {
  years: number;
  /** Years in which the rule looked for an amount, converted one, and stopped its search early. */
  tried: number;
  converted: number;
  stopped: number;
  /** Years with a conversion whose end lies above a ceiling, brings a penalty, or is short. */
  failures: string[];
  /** Calls of the withdrawal hook in the years the rule tried: one more than its passes. */
  passes: number[];
  identityFailures: string[];
}

/** The room left under the household's ceilings by the record `out`, as the test reads the rule (null: none applies). */
function roomsOf(ps: PathState, rule: Extract<SimInput["settings"]["conversions"], { kind: "fill" }>, out: ReturnType<typeof createAssessment>): number | null {
  const { t, f, status, year } = ps;
  const rooms: number[] = [];
  const r = out.taxResult;
  if (rule.bracket !== undefined) rooms.push(ps.taxTable[taxOffset(t, status) + TR.THR0 + rule.bracket + 1]! * f - (r[TO.ORD_TAXABLE]! - r[TO.UNUSED_DEDUCTION]!));
  const due = ps.run.input.household.people.some((p, i) => ps.alive[i] === 1 && Number(ps.run.input.spending.healthcare.find((e) => e.personId === p.id)!.medicareFrom.slice(0, 4)) <= year + 2);
  if (rule.irmaaTier !== undefined && due) rooms.push(ps.chargeTable[chargeOffset(t) + (status === 1 ? CT.THR_JOINT : CT.THR_SINGLE) + rule.irmaaTier]! * f - r[TO.MAGI_IRMAA]!);
  if (rule.underAcaLimit && out.cliffRoom < CLIFF_NONE) rooms.push(out.cliffRoom * f);
  return rooms.length === 0 ? null : Math.min(...rooms);
}

function runConverting(h: number, sweep: FillSweep): void {
  const { input, ss } = convertingHousehold(h);
  expect(validateInput(input), `household ${h}`).toEqual([]);
  const run = prepare(input);
  const rule = input.settings.conversions;
  if (rule.kind !== "fill") throw new Error("not a fill");
  const planner = createPlanWithdrawals();
  const out = createAssessment();
  const ofYear: Array<{ t: number; calls: number; room0: number | null; penalty0: number; short0: boolean; room: number | null; penalty: number; short: boolean }> = [];
  let ps: PathState | null = null;
  const hooks: EngineHooks = {
    decideSpending,
    planWithdrawals(view, decision, assess, w) {
      const converged = planner(view, decision, assess, w);
      assessInto(ps!, w, true, out);
      const room = roomsOf(ps!, rule, out);
      const penalty = out.taxResult[TO.PEN10]! + out.taxResult[TO.PEN20]!;
      const short = out.net < -CASH_TOL;
      // The first call of a year is the one without a conversion, the last the year's own.
      if (ofYear[ofYear.length - 1]?.t !== view.t) ofYear.push({ t: view.t, calls: 0, room0: room, penalty0: penalty, short0: short, room, penalty, short });
      const y = ofYear[ofYear.length - 1]!;
      y.calls++;
      y.room = room;
      y.penalty = penalty;
      y.short = short;
      return converged;
    },
  };
  ps = createPathState(run, hooks, { ...TAX_FUNCTIONS, socialSecurityYear: fixedSocialSecurity(ss) });
  const detail = createPathDetail(run);
  simulatePath(ps, 0, detail);
  if (ps.wn[WN.CONVERSION_FILL_SHORT]! > 0) sweep.stopped++;
  for (const y of ofYear) {
    const v = (slot: number) => detail.year[y.t * YR_REC + slot]!;
    const s = (slot: number) => detail.spending[y.t * SP_REC + slot]!;
    const where = `household ${h}, plan year ${y.t}`;
    sweep.years++;
    if (y.calls > 2) {
      sweep.tried++;
      sweep.passes.push(y.calls - 1);
    }
    for (let a = 0; a < run.accountCount; a++) {
      if (!(detail.account[(y.t * run.accountCount + a) * AC_REC + AC.AVAILABLE]! >= 0)) sweep.failures.push(`${where}: account ${a} below 0`);
    }
    if (v(YR.CONVERSIONS) > 0) {
      sweep.converted++;
      if (y.room0 === null || y.room0 < 0 || y.room === null || y.room < -1e-6) sweep.failures.push(`${where}: room ${y.room0} without, ${y.room} with ${v(YR.CONVERSIONS)}`);
      if (y.penalty > y.penalty0 + CASH_TOL) sweep.failures.push(`${where}: penalties ${y.penalty0}, then ${y.penalty}`);
      if (y.short || y.short0) sweep.failures.push(`${where}: short with ${v(YR.CONVERSIONS)} converted`);
    }
    if (v(YR.PHASE) === 1 && (v(YR.FLAGS) & YEAR_FLAG.UNPAID_TAX) === 0) {
      const sources = v(YR.CASH_INCOME) + v(YR.RMD_TOTAL) + v(YR.WITHDRAWAL_TOTAL);
      const uses = v(YR.TAX) - v(YR.TAX_BASELINE) + v(YR.OTHER_CHARGES) - v(YR.CHARGES_BASELINE) + v(YR.EMPLOYEE) + v(YR.PAYROLL) + s(SP.FUNDED) + s(SP.SURPLUS) + v(YR.PRE_START_CASH);
      if (!(Math.abs(sources - uses) <= CASH_TOL)) sweep.identityFailures.push(`${where}: sources ${sources} against uses ${uses}`);
    }
  }
}

let sweptFills: FillSweep | null = null;
/** 2,000 household-years with every charge on and a fill. */
function theFillSweep(): FillSweep {
  if (sweptFills === null) {
    const sweep: FillSweep = { years: 0, tried: 0, converted: 0, stopped: 0, failures: [], passes: [], identityFailures: [] };
    for (let h = 0; sweep.years < 2000; h++) runConverting(h, sweep);
    sweptFills = sweep;
  }
  return sweptFills;
}

let swept: Sweep | null = null;
/** The sweep, run once for the suite: households until 5,000 household-years, the first 1,000 years with something to take probed for WD-20. */
function theSweep(): Sweep {
  if (swept === null) {
    const sweep = newSweep();
    for (let h = 0; sweep.years < 5000; h++) runHousehold(h, sweep, 1000);
    swept = sweep;
  }
  return swept;
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

describe("WD-19 to WD-21 on seeded random household-years (real tax function)", () => {

  it("WD-19 5,000 household-years: never more than 24 assess calls; each ends with |net| ≤ 0.005, or a surplus and no withdrawal beyond wd, or everything drawn; never not converged", () => {
    const sweep = theSweep();
    const sorted = [...sweep.calls].sort((a, b) => a - b);
    expect(sweep.years).toBeGreaterThanOrEqual(5000);
    expect(sweep.contractFailures).toEqual([]);
    expect(sorted[sorted.length - 1]!).toBeLessThanOrEqual(SMOOTH_MAX_CALLS);
    // The sweep covers what the contract is about.
    expect(sweep.solved).toBeGreaterThan(1000);
    expect(sweep.gross).toBeGreaterThan(500);
    expect(sweep.topUps).toBeGreaterThan(50);
    expect(sweep.short).toBeGreaterThan(50);
    expect(sweep.surplus).toBeGreaterThan(200);
  });

  it("WD-19 the measured cost: under 3 assess calls a year on average, under 5 in a year that is solved; the 99th percentile 7", () => {
    // Measured when the test was written: 5,001 household-years (4,917 in drawdown, 1,830 gross
    // years, 358 top-ups, 136 short, 2,229 with a surplus): 2.73 calls a year on average; 2,555
    // years entered the solver (more than the two bracketing calls), 4.35 calls on average among
    // them; the 99th percentile 7; two years needed 10 and 12 (a root among short linear pieces of
    // the real tax function, where the Illinois step closes the bracket in small steps). Calls
    // per year: 1: 2,376; 2: 70; 3: 1,085; 4: 162; 5: 813; 6: 322; 7: 164; 8: 7; 10: 1; 12: 1. The
    // design's scratch measurement (39,838 years): 2.71, 4.45, 7 at the 99th percentile, 10 at most.
    const sweep = theSweep();
    const sorted = [...sweep.calls].sort((a, b) => a - b);
    const solvedCalls = sweep.calls.filter((c) => c > 2);
    expect(mean(sweep.calls)).toBeLessThan(3);
    expect(mean(solvedCalls)).toBeLessThan(5);
    expect(sorted[Math.floor(0.99 * (sorted.length - 1))]!).toBeLessThanOrEqual(7);
    expect(sorted[sorted.length - 1]!).toBeLessThanOrEqual(12);
  });

  it("WD-20 monotonicity, charges off (with them on, net falls at the limit of the marketplace credit): for 1,000 household-years, net(x + 1) > net(x) at 50 points along the order", () => {
    const sweep = theSweep();
    expect(sweep.monotoneYears).toBe(1000);
    expect(sweep.monotoneFailures).toEqual([]);
  });

  it("WD-21 the cash identity on 1,000 or more drawdown rows: income + withdrawals = tax + contributions + payroll tax + funded + surplus, within 0.005", () => {
    const sweep = theSweep();
    expect(sweep.identityRows).toBeGreaterThanOrEqual(1000);
    expect(sweep.identityFailures).toEqual([]);
  });

  it("K a year is funded whenever any of 200 amounts along the order funds it: 2,000 household-years with every charge on", () => {
    const sweep = theChargedSweep();
    expect(sweep.years).toBeGreaterThanOrEqual(2000);
    expect(sweep.shortProbed).toBeGreaterThan(50);
    expect(sweep.unfunded).toEqual([]);
    expect(sweep.notConverged).toBe(0);
    expect(Math.max(...sweep.calls)).toBeLessThanOrEqual(ASSESS_MAX_CALLS);
  });

  it("K a year takes the smallest amount that pays it: none of 400 smaller ones along the order does, past the credit's limit or Colorado's income steps too: 4,000 household-years", () => {
    const sweep = theStepSweep();
    expect(sweep.solved).toBeGreaterThan(1000);
    expect(sweep.crossed).toBeGreaterThan(200);
    expect(sweep.short).toBeGreaterThan(100);
    expect(sweep.failures).toEqual([]);
    expect(Math.max(...sweep.calls)).toBeLessThanOrEqual(ASSESS_MAX_CALLS);
  });

  it("WD-21 with IRMAA, the marketplace and state tax on, 2,000 household-years: the same identity, charges beside the tax", () => {
    const sweep = theChargedSweep();
    expect(sweep.years).toBeGreaterThanOrEqual(2000);
    expect(sweep.charged).toBeGreaterThan(1000);
    expect(sweep.identityRows).toBeGreaterThanOrEqual(1000);
    expect(sweep.identityFailures).toEqual([]);
  });

  it("a fill never ends above a ceiling that the year without a conversion kept, adds no penalty, converts nothing in a short year and leaves no account below 0: 2,000 household-years, every charge on", () => {
    const sweep = theFillSweep();
    expect(sweep.years).toBeGreaterThanOrEqual(2000);
    expect(sweep.converted).toBeGreaterThan(500);
    expect(sweep.failures).toEqual([]);
    expect(sweep.identityFailures).toEqual([]);
    // At most: the year without, six amounts, and the best of them again.
    expect(Math.max(...sweep.passes)).toBeLessThanOrEqual(8);
  });
});
