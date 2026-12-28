import {
  RetirementProfileDoc,
  StudyInput,
  StudyResult,
  STATES_WITH_OWN_AGE_CURVE,
  STATE_TAX_MODULES,
  STUDY_NOTES,
  RESERVE_Z,
  TIE_Z,
  Z95,
  canonicalJson,
  chargesOff,
  createStudyResolver,
  defaultRunSettings,
  type RetirementProfileDocInput,
  type RunSettings,
  type SimInput,
  type StudyKind,
  type StudyObjective,
  type StudyQuestion,
} from "@meridian/shared";
import { fixtureResolveArgs, fixtureResolveContext } from "@meridian/shared/src/retirement/testFixtures.js";
import { describe, expect, it } from "vitest";
import { WILSON_Z } from "../aggregate.js";
import { EngineInputError, EngineInvariantError } from "../errors.js";
import { realPlannerEnv } from "../plannerEnv.js";
import { prepare } from "../prepare.js";
import { invNorm } from "../rng.js";
import { type PathScores, createPathScores, scoreChunk } from "../score.js";
import { STATE_MODULES, loadChargeData, stateModule } from "../tax/charges/index.js";
import { candidateKey, claimingCandidates, conversionSteps, conversionWindow, isConversion, orderCandidates, rothCandidates } from "./candidates.js";
import { shapley, wholeShares } from "./combined.js";
import { retirementOptions } from "./earliestRetirement.js";
import { freshSeed, runStudy, type StudyDeps, type StudyProgress } from "./index.js";
import { breakEvenHeirBp, pickWinner, verdictOf, type Scored } from "./selection.js";
import { StudyRun } from "./track.js";

/**
 * The studies on made-up scorers: every expected value is worked out by hand from the formula the
 * scorer answers with (optimizers.md §10.2, §10.4), and the last block runs the real engine.
 */

// ---- Helpers ----

interface FrozenOptions {
  /** Edits the fixture's document before it is parsed. */
  doc?: (doc: RetirementProfileDocInput) => void;
  overrides?: Record<string, unknown>;
  settings?: Partial<RunSettings>;
}

/** A study of the shared fixture's household (Alex, June 1975, and Sam, September 1977; plan from October 2026), resolved as the service does. */
function frozenStudy<K extends StudyKind>(question: { kind: K; params?: Partial<Extract<StudyQuestion, { kind: K }>["params"]> }, o: FrozenOptions = {}): Extract<StudyInput, { kind: K }> {
  const args = fixtureResolveArgs();
  const raw = structuredClone(args.doc) as RetirementProfileDocInput;
  o.doc?.(raw);
  const { today, meta } = fixtureResolveContext();
  const source = {
    doc: RetirementProfileDoc.parse(raw),
    overrides: o.overrides ?? {},
    settings: { ...defaultRunSettings(), ...o.settings },
    baseline: args.baseline,
    today,
    meta,
  };
  const { input, issues } = createStudyResolver(source, realPlannerEnv())({});
  if (input === undefined) throw new Error(`the test's plan does not resolve: ${JSON.stringify(issues.filter((i) => i.severity === "error"))}`);
  return StudyInput.parse({ schemaVersion: 1, kind: question.kind, params: question.params ?? {}, base: input, source }) as Extract<StudyInput, { kind: K }>;
}

/** One path's figures; what is left out is 0, and a path succeeds unless it says otherwise. */
interface PathFigures {
  success?: boolean;
  free?: number;
  deferred?: number;
  spend?: number;
  federalTax?: number;
  charges?: number;
  irmaa?: number;
  stateTax?: number;
  convertedReal?: number;
  convertingYears?: number;
  taxFromPreTaxYears?: number;
}

interface FakeEngine extends StudyDeps {
  /** Every scoring call, in order. */
  readonly calls: { input: SimInput; from: number; to: number }[];
  readonly progress: StudyProgress[];
}

/** A scorer that answers path k of a plan from a formula. */
function fakeEngine(frozen: StudyInput, figures: (input: SimInput, k: number) => PathFigures, o: { paths?: number } = {}): FakeEngine {
  const calls: FakeEngine["calls"] = [];
  const progress: StudyProgress[] = [];
  return {
    calls,
    progress,
    paths: (input) => o.paths ?? input.settings.paths,
    resolve: createStudyResolver(frozen.source, realPlannerEnv()),
    onProgress: (p) => void progress.push(p),
    score: async (input, { from, to }): Promise<PathScores> => {
      calls.push({ input, from, to });
      const out = createPathScores(from, to);
      for (let k = from; k < to; k++) {
        const { success = true, ...numbers } = figures(input, k);
        out.success[k - from] = success ? 1 : 0;
        for (const [name, value] of Object.entries(numbers) as [Exclude<keyof PathFigures, "success">, number][]) out[name][k - from] = value;
      }
      return out;
    },
  };
}

const all = (n: number) => ({ paths: n });
const age = (input: SimInput, who = 0) => Number(input.household.people[who]!.retirementMonth.slice(0, 4)) - input.household.people[who]!.birthYear;
const spending = (input: SimInput) => Number(input.spending.baseAnnualCents) / 100;
const reasonsOf = (e: { reasons: { code: string }[] }) => e.reasons.map((r) => r.code);

// ---- Constants ----

describe("constants shared cannot import", () => {
  it("Z95 is Wilson's z, TIE_Z is invNorm(0.995), RESERVE_Z is invNorm(0.9975)", () => {
    expect(Z95).toBe(WILSON_Z);
    expect(TIE_Z).toBe(invNorm(0.995));
    expect(RESERVE_Z).toBe(invNorm(0.9975));
  });

  it("the state modules and the states with their own age curve equal the engine's data", () => {
    const data = loadChargeData();
    expect(Object.keys(STATE_TAX_MODULES)).toEqual(Object.keys(STATE_MODULES));
    for (const [code, info] of Object.entries(STATE_TAX_MODULES)) {
      const sets = stateModule(code)!.ruleSets(data);
      expect(info.ruleSets, code).toEqual(sets.map((r) => r.id));
      expect(info.disputed, code).toEqual(sets.filter((r) => r.disputed).map((r) => r.id));
    }
    expect(STATES_WITH_OWN_AGE_CURVE).toEqual(data.aca.statesWithOwnCurve);
  });

  it("O6 the fresh seed", () => {
    expect([freshSeed(1), freshSeed(2_147_483_649), freshSeed(0), freshSeed(4_294_967_295)]).toEqual([2_147_483_649, 1, 2_147_483_648, 2_147_483_647]);
    // The two reserves: 2^31 + 2^28 + 1 and 2^31 + 2^29 + 1.
    expect([freshSeed(1, 1), freshSeed(1, 2)]).toEqual([2_415_919_105, 2_684_354_561]);
  });
});

// ---- Selection (O1, O2, O5, O7) ----

describe("selection and verdict", () => {
  /** Named plans of `n` paths, each path's figures by formula, as scored tracks. */
  async function plans(n: number, figures: Record<string, (k: number) => PathFigures>, objective: StudyObjective = "after_tax_wealth") {
    const frozen = frozenStudy({ kind: "withdrawal_order" });
    const deps = fakeEngine(frozen, (input, k) => figures[input.meta.scenarioName]!(k), all(n));
    const run = new StudyRun(frozen, deps);
    const list: Scored[] = [];
    for (const key of Object.keys(figures)) {
      const track = run.track({ ...frozen.base, meta: { ...frozen.base.meta, scenarioName: key } });
      await run.extend(track, n);
      list.push({ key, track });
    }
    const pick = (o = objective) => {
      const { leader, winner, tied, eligible } = pickWinner(run, list, list, list[0]!, o);
      return { leader: leader.key, winner: winner.key, tied: [...tied], eligible: [...eligible] };
    };
    return { run, list, pick, track: (key: string) => list.find((c) => c.key === key)!.track };
  }

  it("O1 after-tax wealth: 128,000 free and 176,000 deferred at 22% leave 265,280", async () => {
    // 128,000 + 0.78 × 176,000 = 128,000 + 137,280; with 10,000 spent the lifetime income is 275,280.
    const { track } = await plans(1, { a: () => ({ free: 128_000, deferred: 176_000, spend: 10_000 }) });
    expect(track("a").score()).toMatchObject({
      afterTaxReal: { p10: "26528000", p50: "26528000", mean: "26528000" },
      freeMean: "12800000",
      deferredMean: "17600000",
      lifetimeIncomeMean: "27528000",
    });
  });

  it("O2 the break-even heir rate: 36,000 more free and 40,000 less deferred tie at 10%", async () => {
    const { track } = await plans(1, { a: () => ({ free: 0, deferred: 100_000 }), b: () => ({ free: 36_000, deferred: 60_000 }), c: () => ({ free: 5, deferred: 100_000 }) });
    expect(breakEvenHeirBp(track("a"), track("b"))).toBe(1000);
    expect(breakEvenHeirBp(track("a"), track("c"))).toBeUndefined();
    // At the default 22%: 36,000 − 0.78 × 40,000 = 4,800.
    expect(Number(track("b").score().afterTaxReal.mean) - Number(track("a").score().afterTaxReal.mean)).toBe(480_000);
  });

  it("O5 a leader whose futures fail more often is out; of two that tie, the first in the list wins", async () => {
    // A: +50,000, wins path 0 (naive fails there) and loses paths 1 to 12: 10² / 13 = 7.69 > 3.841.
    // B: +40,000. C: +39,500 ± 10,000 by turns: against B the mean is −500 and its error 10,000 / √1,999 = 223.7,
    // and 500 < 2.5758 × 223.7 = 576.
    const naive = (k: number) => ({ success: k !== 0, free: 1_000_000 });
    const { pick } = await plans(2000, {
      naive,
      A: (k) => ({ success: k === 0 || k > 12, free: 1_050_000 }),
      C: (k) => ({ ...naive(k), free: 1_039_500 + (k % 2 === 0 ? 10_000 : -10_000) }),
      B: (k) => ({ ...naive(k), free: 1_040_000 }),
    });
    expect(pick()).toEqual({ leader: "B", winner: "C", tied: ["C", "B"], eligible: ["naive", "C", "B"] });
  });

  it("a practical tie: less than 0.1% of the naive plan's mean, however certain", async () => {
    const flat = (free: number) => () => ({ free });
    const near = await plans(10, { naive: flat(1_000_000), a: flat(1_000_999) });
    expect(near.pick()).toMatchObject({ leader: "a", winner: "naive", tied: ["naive", "a"] });
    const apart = await plans(10, { naive: flat(1_000_000), a: flat(1_001_000) });
    expect(apart.pick()).toMatchObject({ leader: "a", winner: "a", tied: ["a"] });
  });

  it("success: the naive plan wins any tie it is in; else the most after-tax wealth of the tie set", async () => {
    // Fails in the first n paths: 5 against 0 is 4² / 5 = 3.2, a tie; 6 is 5² / 6 = 4.17, not one.
    const failing = (n: number, free: number) => (k: number) => ({ success: k >= n, free });
    expect((await plans(100, { naive: failing(5, 1), a: failing(0, 9) })).pick("success")).toMatchObject({ leader: "a", winner: "naive" });
    const { pick } = await plans(100, { naive: failing(20, 1), a: failing(3, 5), b: failing(0, 2), c: failing(1, 3) });
    expect(pick("success")).toEqual({ leader: "b", winner: "a", tied: ["a", "b", "c"], eligible: ["naive", "a", "b", "c"] });
  });

  it("the verdict on the paths that decide", async () => {
    const naive = () => ({ free: 100 });
    const { run, track } = await plans(1000, {
      naive,
      better: () => ({ free: 110 }),
      // One path in ten gains 1,000, the others lose 10: the mean is +91, the median −10.
      few: (k) => ({ free: k % 10 === 0 ? 1100 : 90 }),
      worse: () => ({ free: 90 }),
      riskier: (k) => ({ free: 110, success: k > 9 }),
    });
    const verdict = (key: string, objective: StudyObjective = "after_tax_wealth") => verdictOf(run.pair(track("naive"), track(key), "afterTax"), objective);
    expect(["better", "few", "worse", "riskier"].map((k) => verdict(k))).toEqual(["beats_naive", "mixed", "not_confirmed", "not_confirmed"]);
    expect(verdict("better", "success")).toBe("not_confirmed");
    expect(verdictOf(run.pair(track("riskier"), track("naive"), "afterTax"), "success")).toBe("beats_naive");
  });

  it("a reserve is judged by a stricter measure, in money and in futures", async () => {
    // By turns 40 above and below 2.5, with one future more above: 2.5 + 80 / 1,600 = 2.55 on average and 42.5 in the middle.
    // The error is 40 / √1,599 = 1.0003, so the gain is 2.55 errors: more than 1.96, less than 2.807.
    const { run, track } = await plans(1600, {
      naive: (k) => ({ free: 100, success: k >= 10 }),
      gain: (k) => ({ free: 102.5 + (k % 2 === 0 || k === 1 ? 40 : -40), success: k >= 10 }),
      // Eight futures won: 7² / 8 = 6.125, more than 1.96² = 3.84 and less than 2.807² = 7.88. Ten: 9² / 10 = 8.1.
      eight: (k) => ({ free: 100, success: k >= 2 }),
      ten: () => ({ free: 100 }),
    });
    const verdict = (key: string, z: number, objective: StudyObjective = "after_tax_wealth") => verdictOf(run.pair(track("naive"), track(key), "afterTax"), objective, z);
    expect([verdict("gain", Z95), verdict("gain", RESERVE_Z)]).toEqual(["beats_naive", "not_confirmed"]);
    expect([verdict("eight", Z95, "success"), verdict("eight", RESERVE_Z, "success"), verdict("ten", RESERVE_Z, "success")]).toEqual(["beats_naive", "not_confirmed", "beats_naive"]);
  });

  it("O7 the paths that must succeed, rounded up", () => {
    const frozen = frozenStudy({ kind: "sensitivity" });
    const need = (paths: number) => new StudyRun(frozen, fakeEngine(frozen, () => ({}), all(paths))).need(9000);
    expect([need(10_000), need(69)]).toEqual([9000, 63]); // 0.9 × 69 = 62.1
  });
});

// ---- Candidate lists ----

describe("candidate lists", () => {
  it("withdrawal orders: the standard ones with the plan's reserve, and the plan's own when it is another", () => {
    const own = (bracket: number) => orderCandidates({ ...defaultRunSettings(), withdrawalOrder: { kind: "bracket_fill", bracket, cashReserveCents: "700" } });
    const standard = ["order:proportional", "order:bracket_fill:0", "order:bracket_fill:1", "order:bracket_fill:2", "order:bracket_fill:3"];
    expect(own(4).specs.map((s) => s.key)).toEqual(["order:default", "order:bracket_fill:4", ...standard]);
    expect(own(2).specs.map((s) => s.key)).toEqual(["order:default", "order:bracket_fill:2", ...standard.filter((k) => k !== "order:bracket_fill:2")]);
    expect(own(2).specs.every((s) => s.label.type === "order" && s.label.order.cashReserveCents === "700")).toBe(true);
  });

  it("Roth: the window runs from the first drawdown year to the year before the first RMD", () => {
    // Alex retires in 2035-06 and is 75 in 2050 (born 1960 or later: RMDs from 75), so 2035 to 2049: 15 years.
    // Sam has no pre-tax money. 150,000 / 15 = 10,000 a year; a quarter is 2,500, to the nearest thousand 3,000.
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const window = conversionWindow(frozen);
    expect(window).toEqual({ fromYear: 2035, years: 15, lastAge: 74, birthYears: [1975], preTaxCents: 15_000_000n });
    const { specs, naiveKey, currentKey } = rothCandidates(frozen, window);
    expect([naiveKey, currentKey]).toEqual(["none", "schedule"]);
    expect(specs.map((s) => s.key)).toEqual([
      "none", "schedule", "fill:b0", "fill:b1", "fill:b2", "fill:b3", "fill:t0", "fill:t1", "fill:t2",
      "level:300000", "level:500000", "level:1000000", "fill:b2:t0", "fill:b3:t0", "fill:b3:t1",
      "fill:b0:s5000", "fill:b1:s5000", "fill:b2:s5000", "fill:b3:s5000", "fill:t0:s5000", "fill:t1:s5000", "fill:t2:s5000", "fill:b2:t0:s5000", "fill:b3:t0:s5000", "fill:b3:t1:s5000",
    ]);
  });

  it("Roth: ceilings that cannot bind are left out, the marketplace limit comes with a quote", () => {
    const keys = (o: FrozenOptions) => {
      const frozen = frozenStudy({ kind: "roth_conversion" }, o);
      return rothCandidates(frozen, conversionWindow(frozen)).specs.map((s) => s.key);
    };
    expect(keys({ settings: { charges: chargesOff() } }).filter((k) => /t\d|aca/.test(k))).toEqual([]);
    const quoted = (doc: RetirementProfileDocInput) => void (doc.spending.healthcare.marketplace = { p1: { benchmarkMonthlyCents: "90000", quotedAtAge: 51 } });
    expect(keys({ doc: quoted }).filter((k) => k.includes("aca"))).toEqual(["fill:b1:aca", "fill:b2:aca", "fill:t0:aca", "fill:b1:aca:s5000", "fill:b2:aca:s5000", "fill:t0:aca:s5000"]);
    // The plan's own rule is the current plan, once.
    const rule = { kind: "fill" as const, bracket: 1, underAcaLimit: false, shareBp: 10_000, window: {} };
    expect(keys({ settings: { conversions: rule } }).slice(0, 4)).toEqual(["none", "fill:b1", "fill:b0", "fill:b2"]);
  });

  it("Roth steps: a quarter of the share or amount, three years, one ceiling moved, added or left out; then a tenth and one year", () => {
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const window = conversionWindow(frozen);
    const { near, fine } = conversionSteps(frozen, window);
    const from = (rule: object, step = near) => {
      const label = StudyResult.shape.candidates.element.shape.label.parse({ type: "conversions", rule });
      return isConversion(label) ? step(label).map(candidateKey) : [];
    };
    // The default window ends at 74, so three years less is 71 and three more 77. No marketplace quote: no such limit to add.
    expect(from({ kind: "fill", bracket: 2 })).toEqual(["fill:b2:s7500", "fill:b2:to71", "fill:b2:to77", "fill:b1", "fill:b3", "fill:b2:t0", "fill:b2:t1", "fill:b2:t2"]);
    // 77 − 3 is the default window again, and has its key; either of two ceilings can go.
    expect(from({ kind: "fill", bracket: 3, irmaaTier: 0, shareBp: 7500, window: { lastAge: 77 } })).toEqual([
      "fill:b3:t0:s5000:to77", "fill:b3:t0:to77", "fill:b3:t0:s7500", "fill:b3:t0:s7500:to80", "fill:b2:t0:s7500:to77", "fill:b4:t0:s7500:to77", "fill:b3:t1:s7500:to77", "fill:t0:s7500:to77", "fill:b3:s7500:to77",
    ]);
    // 7,500 and 12,500 to the nearest thousand, halves up: 8,000 and 13,000. A tenth: 9,000 and 11,000.
    const level = { kind: "level", annualCents: "1000000" };
    expect(from(level)).toEqual(["level:800000", "level:1300000", "level:1000000:to71", "level:1000000:to77"]);
    expect(from(level, fine)).toEqual(["level:900000", "level:1100000", "level:1000000:to73", "level:1000000:to75"]);
    expect(from({ kind: "fill", bracket: 2 }, fine)).toEqual(["fill:b2:s9000", "fill:b2:to73", "fill:b2:to75"]);
    // Nothing under a tenth of the room, and no window that ends before it starts: Alex is 60 in 2035.
    expect(from({ kind: "fill", bracket: 2, shareBp: 1000, window: { lastAge: 60 } }, fine)).toEqual(["fill:b2:s2000:to60", "fill:b2:s1000:to61"]);
    expect([near({ type: "no_conversions" }), near({ type: "schedule" })]).toEqual([[], []]);
    const quoted = frozenStudy({ kind: "roth_conversion" }, { doc: (doc) => void (doc.spending.healthcare.marketplace = { p1: { benchmarkMonthlyCents: "90000", quotedAtAge: 51 } }) });
    const steps = conversionSteps(quoted, conversionWindow(quoted));
    expect(steps.near({ type: "conversions", rule: { kind: "fill", irmaaTier: 0, underAcaLimit: false, shareBp: 10_000, window: {} } }).map(candidateKey)).toContain("fill:t0:aca");
  });

  it("claiming: 62 to 70 for each person, own ages in months added, the plan's own first", () => {
    const list = (o: FrozenOptions = {}) => claimingCandidates(frozenStudy({ kind: "claiming" }, o));
    const both = list();
    expect(both.specs).toHaveLength(81);
    expect([both.naiveKey, both.currentKey, both.specs[0]!.key, both.specs[1]!.key]).toEqual(["claim:p1-67-0:p2-67-0", "claim:p1-67-0:p2-67-0", "claim:p1-67-0:p2-67-0", "claim:p1-62-0:p2-62-0"]);
    const months = (doc: RetirementProfileDocInput) => {
      for (const p of ["p1", "p2"] as const) (doc.socialSecurity[p] as { claimAge: object }).claimAge = { years: 66, months: 6 };
    };
    expect(list({ doc: months }).specs).toHaveLength(100);
  });

  it("O25 one person receiving: one row, and only ages from the plan's first month on", () => {
    const keys = (birthMonth: number) =>
      claimingCandidates(
        frozenStudy(
          { kind: "claiming" },
          {
            doc: (doc) => {
              doc.socialSecurity.p1 = { mode: "receiving", monthlyCents: "200000", asOfYear: 2026, startedMonth: "2025-01" };
              Object.assign(doc.people.p2!, { birthYear: 1962, birthMonth });
            },
          },
        ),
      ).specs.map((s) => s.key);
    const from = (first: number) => ["claim:p2-67-0", ...[62, 63, 64, 65, 66, 68, 69, 70].filter((a) => a >= first).map((a) => `claim:p2-${a}-0`)];
    expect(keys(10)).toEqual(from(64)); // 64 in October 2026, the plan's first month
    expect(keys(9)).toEqual(from(65)); // 64 in September, a month too early
  });

  it("retirement ages: now, then together year by year until one reaches the last age", () => {
    // Alex is 51 in October 2026 and plans 60; Sam is 49 and plans 62. The first move with someone still working:
    // twelve years earlier (48 and 50; Alex, already 51, stops at once). The last: Sam at 75, Alex at 73.
    const { base } = frozenStudy({ kind: "earliest_retirement" });
    const options = retirementOptions(base, base.household.people);
    expect(options.slice(0, 3).map((o) => o.key)).toEqual(["now", "p1-51:p2-50", "p1-51:p2-51"]);
    expect(options[5]!.key).toBe("p1-52:p2-54"); // eight years earlier
    expect(options.at(-1)!.key).toBe("p1-73:p2-75");
    expect(options).toHaveLength(27); // now and the moves −12 to +13
    expect(retirementOptions(base, [base.household.people[0]!]).map((o) => o.key)).toEqual(["now", ...Array.from({ length: 24 }, (_, i) => `p1-${52 + i}`)]);
    // A plan of 73 looks five years further.
    const late = frozenStudy({ kind: "earliest_retirement" }, { overrides: { people: { p1: { retirementAge: 73 } } } }).base;
    expect(retirementOptions(late, [late.household.people[0]!]).at(-1)!.key).toBe("p1-78");
  });
});

// ---- The stages ----

describe("a comparison's stages", () => {
  /** After-tax wealth 1,000,000 plus a gain that depends on the conversion rule. */
  const gains = (gain: (key: string) => number) => (input: SimInput, k: number) => {
    const rule = input.settings.conversions;
    const key = rule.kind === "level" ? `level:${rule.annualCents}` : rule.kind === "fill" ? `fill:${rule.bracket ?? "-"}:${rule.irmaaTier ?? "-"}:${rule.shareBp}:${rule.window.lastAge ?? "-"}` : input.rothConversions.length > 0 ? "schedule" : "none";
    return { free: 1_000_000 + gain(key) + (k % 7), ...(rule.kind === "schedule" ? {} : { convertedReal: 100, convertingYears: 2, taxFromPreTaxYears: key.startsWith("level") ? 2 : 0 }) };
  };

  it("screen 2,000, refine from the best two until neither has a new neighbour, final and confirm at the full count; no path twice", async () => {
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const best = "fill:2:-:7500:-";
    const deps = fakeEngine(frozen, gains((key) => (key === best ? 60_000 : key.startsWith("fill:2:-") ? 50_000 : key.startsWith("fill:1:-") ? 30_000 : key === "schedule" ? 5_000 : 0)));
    const result = StudyResult.parse(await runStudy(frozen, deps));
    expect(result).toMatchObject({ winnerKey: "fill:b2:s7500", naiveKey: "none", currentKey: "schedule", verdict: "beats_naive", objective: "after_tax_wealth", notes: [] });
    // 25 on the first list. Round 1 steps from b2 (50,000; its half does the same in every future, so it is no second choice) and b1 (30,000):
    // b2 has s7500, to71, to77, t1 and t2 to add, b1 s7500, to71, to77, t0, t1 and t2: 11. Round 2 from b2:s7500, now the best:
    // to71, to77, b3:s7500 and three tiers: 6. Then nothing new leads. The small steps from it: s6500, s8500, to73 and to75: 4.
    expect(result.candidates).toHaveLength(25 + 11 + 6 + 4);
    const at = (key: string) => result.candidates.find((c) => c.key === key)!;
    expect(at("fill:b2:s7500")).toMatchObject({ stage: "final", tied: true, eligible: true, vsNaive: { meanDiff: "6000000", seCents: "0", won: 0, lost: 0, moneyDistinct: true, betterBp: 10_000 } });
    expect(at("fill:b0")).toMatchObject({ stage: "screen", score: { paths: 2000 } });
    expect(at("fill:b2:s8500")).toMatchObject({ stage: "refine", score: { paths: 2000 } });
    // Variants stand in order of merit behind the first list.
    expect(result.candidates[25]!.key).toBe("fill:b2:s7500");
    expect(result.confirm).toMatchObject({ seed: 2_147_483_649, paths: 10_000, pair: { meanDiff: "6000000" } });
    // The current plan, and the best one outside the tie set.
    expect(result.confirm!.others.map((o) => [o.key, o.pair.meanDiff])).toEqual([["schedule", "500000"], ["fill:b2", "5000000"]]);

    const ranges = deps.calls.map((c) => `${c.input.settings.seed}:${c.from}-${c.to}`);
    expect(ranges.filter((r) => r === "1:0-2000")).toHaveLength(46);
    // Five different outcomes in all: 60, 50, 30, 5 and 0 thousand; the naive and the current plan are the last two.
    expect(ranges.filter((r) => r === "1:2000-10000")).toHaveLength(5);
    expect(ranges.slice(-4)).toEqual(Array(4).fill("2147483649:0-10000"));
    expect(ranges).toHaveLength(55);
    const last = deps.progress.at(-1)!;
    expect(last).toEqual({ donePaths: 46 * 2000 + 5 * 8000 + 4 * 10_000, totalPaths: last.donePaths, stage: "confirm" });
    expect(deps.progress.every((p) => p.totalPaths >= p.donePaths)).toBe(true);
    expect([...new Set(deps.progress.map((p) => p.stage))]).toEqual(["screen", "refine", "final", "confirm"]);
  });

  it("a leader that fails too many futures is stepped from as well: a smaller part of it may not", async () => {
    // Filling bracket 4 gains 50,000 and fails 1 future in 100 (20 of 2,000: 19² / 20 = 18.05 > 3.841); three quarters of it gains 40,000
    // and fails none, half of it nothing. Nothing else gains, so only the ineligible leader has that neighbour.
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const plain = gains((key) => (key === "fill:3:-:10000:-" ? 50_000 : key === "fill:3:-:7500:-" ? 40_000 : 0));
    const deps = fakeEngine(frozen, (input, k) => ({ ...plain(input, k), success: !(input.settings.conversions.kind === "fill" && input.settings.conversions.bracket === 3 && input.settings.conversions.shareBp === 10_000 && k % 100 === 0) }));
    const result = await runStudy(frozen, deps);
    expect(result).toMatchObject({ winnerKey: "fill:b3:s7500", verdict: "beats_naive" });
    expect(result.candidates.find((c) => c.key === "fill:b3")).toMatchObject({ eligible: false });
    expect(result.reasons).toMatchObject([{ code: "success_falls", data: { key: "fill:b3" } }]);
  });

  /**
   * Filling bracket 1 gains 50,000 times the share, and a little for the last age, so that its variants lead
   * and differ. With more than `safe` of the room one future in 476 fails: numbers 1, 477, 953, 1429 and 1905 of the first
   * 2,000 ((5 − 1)² / 5 = 3.2 < 3.841: allowed), and 22 of 10,000 (21² / 22 = 20.0: refused).
   */
  const failing = (safe: number) => (input: SimInput, k: number) => {
    const rule = input.settings.conversions;
    if (rule.kind !== "fill" || rule.bracket !== 1) return { free: 1_000_000 + (k % 7) };
    return { free: 1_000_000 + (k % 7) + (50_000 * rule.shareBp) / 10_000 + 10 * (rule.window.lastAge ?? 74), success: rule.shareBp <= safe || k % 476 !== 1 };
  };

  it("when the finalists all fail on the full count, others go there: the best of what is left wins", async () => {
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const deps = fakeEngine(frozen, failing(7_500));
    const result = StudyResult.parse(await runStudy(frozen, deps));
    // Three quarters: 37,500 and ten times the last age. The refused ones are not in the headline, so the reason names the best of them.
    expect(result).toMatchObject({ verdict: "beats_naive" });
    expect(result.winnerKey).toMatch(/^fill:b1:.*s7500/);
    expect(result.candidates.filter((c) => c.score?.paths === 10_000 && !c.eligible).length).toBeGreaterThanOrEqual(6);
    expect(result.reasons).toMatchObject([{ code: "success_falls", data: { won: 0, lost: 22, fresh: false } }]);
    expect(deps.progress.every((p) => p.totalPaths >= p.donePaths)).toBe(true);
  });

  it("when nothing that gains holds on the full count, the reason is the futures it fails, not a lead of the plan", async () => {
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const result = StudyResult.parse(await runStudy(frozen, fakeEngine(frozen, failing(0))));
    expect(result).toMatchObject({ winnerKey: "none", verdict: "naive_best" });
    expect(result.reasons[0]).toMatchObject({ code: "success_falls", data: { won: 0, lost: 22 } });
    for (const { code, data } of result.reasons) if (code === "naive_leads") expect(Number(data["meanDiffCents"])).toBeLessThanOrEqual(0);
  });

  /** The first check's fresh seed and the two of the reserves, under the study's seed 1. */
  const CHECKS = [2_147_483_649, 2_415_919_105, 2_684_354_561];

  /**
   * Filling bracket 1 gains 50,000 times the share. With more than three quarters of the room 3 futures of the search's
   * 10,000 fail ((3 − 1)² / 3 = 1.33 < 3.84: allowed) and 10 of any other 10,000 (9² / 10 = 8.1: refused).
   */
  const narrow = (input: SimInput, k: number): PathFigures => {
    const { conversions: rule, seed } = input.settings;
    if (rule.kind !== "fill" || rule.bracket !== 1) return { free: 1_000_000 + (k % 7) };
    return { free: 1_000_000 + (k % 7) + (50_000 * rule.shareBp) / 10_000 + (rule.window.lastAge ?? 74), success: rule.shareBp <= 7_500 || k >= (seed === 1 ? 3 : 10) };
  };

  it("a leader that passes the full count narrowly and fails its check makes way for a choice that lost no future, checked on futures of its own", async () => {
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const deps = fakeEngine(frozen, narrow);
    const result = StudyResult.parse(await runStudy(frozen, deps));
    expect(result.verdict).toBe("beats_naive");
    expect(result.winnerKey).toMatch(/^fill:b1:.*s7500/);
    // 37,500 and the last age.
    expect(Number(result.confirm!.pair.meanDiff)).toBeGreaterThanOrEqual(3_750_000);
    expect(result.confirm).toMatchObject({ seed: CHECKS[1], paths: 10_000, pair: { won: 0, lost: 0 } });
    // The first choice, with what refused it.
    const [first, ...more] = result.confirm!.failed!;
    expect(more).toEqual([]);
    expect(first).toMatchObject({ seed: CHECKS[0], pair: { won: 0, lost: 10, successDistinct: true } });
    expect(result.candidates.find((c) => c.key === first!.key)).toMatchObject({ eligible: true, tied: false, score: { paths: 10_000 }, vsNaive: { won: 0, lost: 3 } });
    expect(result.reasons[0]).toEqual({ code: "check_failed", data: { key: first!.key, seed: CHECKS[0], moreFail: true, won: 0, lost: 10, meanDiffCents: first!.pair.meanDiff, seCents: "0" } });
    // Its check is the last thing that ran, on a seed nothing else saw before.
    const seeds = deps.calls.map((c) => c.input.settings.seed);
    expect(seeds.slice(seeds.indexOf(CHECKS[1]!)).every((s) => s === CHECKS[1])).toBe(true);
    expect(new Set(deps.calls.map((c) => `${canonicalJson(c.input as never)}:${c.from}`)).size).toBe(deps.calls.length);
    const last = deps.progress.at(-1)!;
    expect(last.totalPaths).toBe(last.donePaths);
    expect(deps.progress.every((p) => p.totalPaths >= p.donePaths)).toBe(true);
  });

  it("a reserve that loses no future goes before one that gains more and loses one in 10,000, which is taken when there is no other", async () => {
    // Filling bracket 1 fails its check at any share. The other fills gain 25,000 and lose one future of every 10,000; a yearly amount gains 10,000.
    const study = async (levelHelps: boolean) => {
      const frozen = frozenStudy({ kind: "roth_conversion" });
      const deps = fakeEngine(frozen, (input, k) => {
        const { conversions: rule, seed } = input.settings;
        const free = 1_000_000 + (k % 7);
        if (rule.kind === "schedule") return { free };
        if (rule.kind === "level") return { free: free + (levelHelps ? 10_000 : -10_000) };
        return rule.bracket === 1 ? { free: free + 50_000, success: k >= (seed === 1 ? 3 : 10) } : { free: free + 25_000, success: k !== 9_000 };
      });
      return StudyResult.parse(await runStudy(frozen, deps));
    };
    const safe = await study(true);
    expect(safe).toMatchObject({ verdict: "beats_naive", confirm: { seed: CHECKS[1], pair: { won: 0, lost: 0, meanDiff: "1000000" } } });
    expect(safe.winnerKey).toMatch(/^level:/);
    const next = await study(false);
    expect(next).toMatchObject({ verdict: "beats_naive", confirm: { seed: CHECKS[1], pair: { won: 0, lost: 1, meanDiff: "2500000" } } });
    expect(next.winnerKey).not.toMatch(/^(level|fill:b1)/);
  });

  it("when the rules that gain most all lose futures the first look could not see, the search goes on to smaller ones", async () => {
    // Every rule fails the futures 2,000 to 2,002 on the search's seed (unseen by the 2,000 of the first look, allowed on the full count:
    // (3 − 1)² / 3 = 1.33 < 3.84) and 10 on any other. Only half the room of the lowest bracket loses none, and it gains least: 10,000.
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const small = ({ settings: { conversions: rule } }: SimInput) => rule.kind === "fill" && rule.bracket === 0 && rule.irmaaTier === undefined && rule.shareBp === 5_000;
    const study = async (some: (input: SimInput) => boolean) => {
      const deps = fakeEngine(frozen, (input, k) => {
        const { conversions: rule, seed } = input.settings;
        const free = 1_000_000 + (k % 7);
        if (rule.kind === "schedule") return { free };
        if (some(input)) return { free: free + 10_000 };
        const gain = rule.kind === "level" ? 30_000 : 40_000 + (rule.bracket ?? 5) * 2_000 + (rule.irmaaTier ?? 5) * 100 + rule.shareBp / 10;
        return { free: free + gain, success: seed === 1 ? k < 2_000 || k > 2_002 : k >= 10 };
      });
      return { deps, result: StudyResult.parse(await runStudy(frozen, deps)) };
    };
    const { deps, result } = await study(small);
    expect(result).toMatchObject({ verdict: "beats_naive", confirm: { seed: CHECKS[1], pair: { won: 0, lost: 0, meanDiff: "1000000" }, failed: [{ pair: { won: 0, lost: 10 } }] } });
    expect(result.winnerKey).toMatch(/^fill:b0:s5000/);
    expect(deps.progress.every((p) => p.totalPaths >= p.donePaths)).toBe(true);
    // Without that one it ends, four looks of eight at the most, after the plan, its own rule, the four best and the safest: 7 + 32 on the full count, and no reserve.
    const none = await study(() => false);
    expect(none.result).toMatchObject({ verdict: "not_confirmed", confirm: { seed: CHECKS[0] } });
    expect(none.result.confirm!.failed).toBeUndefined();
    expect(none.result.candidates.filter((c) => c.score?.paths === 10_000).length).toBeLessThanOrEqual(7 + 32);
  });

  it("a reserve with a clear gain that the middle future has no part in is told as that", async () => {
    // Filling bracket 1 fails its check. Any other rule gains 40,000 in 5,050 of 10,000 futures, on the reserves' own seeds in 4,950: 19,800 on
    // average, 40,000 × √(0.495 × 0.505 / 9,999) = 200 its error, and 0 in the middle.
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const deps = fakeEngine(frozen, (input, k) => {
      const { conversions: rule, seed } = input.settings;
      if (rule.kind === "schedule") return { free: 1_000_000 };
      if (rule.kind === "fill" && rule.bracket === 1) return { free: 1_080_000, success: k >= (seed === 1 ? 3 : 10) };
      return { free: 1_000_000 + ((k * 7_919) % 10_000 < (seed === CHECKS[1] || seed === CHECKS[2] ? 4_950 : 5_050) ? 40_000 : 0) };
    });
    const result = StudyResult.parse(await runStudy(frozen, deps));
    expect(result).toMatchObject({ verdict: "not_confirmed", confirm: { seed: CHECKS[0] } });
    const told = result.reasons.filter((r) => r.code === "check_failed");
    expect(told.length).toBeGreaterThan(0);
    for (const { data } of told) expect(data).toMatchObject({ moreFail: false, won: 0, lost: 0, meanDiffCents: "1980000", medianDiffCents: "0" });
    expect(Number(told[0]!.data["seCents"])).toBeCloseTo(20_000, -2);
  });

  it("a choice that did well on the search's futures alone is no reserve: those of the failed check count too", async () => {
    // Every rule looks 30,000 better on the search's seed, none on another: 15,000 over both, and nothing in the middle future of them.
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const deps = fakeEngine(frozen, (input, k) => {
      const { conversions: rule, seed } = input.settings;
      const level = rule.kind === "fill" ? (rule.bracket ?? 5) + (rule.irmaaTier ?? 7) * 10 : 0;
      return { free: 1_000_000 + (k % 7) + (rule.kind === "schedule" ? 0 : seed === 1 ? 30_000 + level : -30_000 - level) };
    });
    const result = StudyResult.parse(await runStudy(frozen, deps));
    expect(result).toMatchObject({ verdict: "not_confirmed", confirm: { seed: CHECKS[0] } });
    expect(result.confirm!.failed).toBeUndefined();
    expect(new Set(deps.calls.map((c) => c.input.settings.seed))).toEqual(new Set([1, CHECKS[0]]));
    expect(reasonsOf(result)).toEqual(["within_noise"]);
  });

  it("no more than two reserves are checked; when none holds, the leader stays as not confirmed and every check is told", async () => {
    // Filling bracket 1 fails 10 more futures of every seed but the search's; the others gain less, and nothing on the seeds of their own checks.
    const frozen = frozenStudy({ kind: "roth_conversion" });
    const deps = fakeEngine(frozen, (input, k) => {
      const { conversions: rule, seed } = input.settings;
      const { free } = narrow(input, k);
      if (rule.kind === "schedule" || (rule.kind === "fill" && rule.bracket === 1)) return { free: free!, success: rule.kind === "schedule" || k >= (seed === 1 ? 3 : 10) };
      const gain = rule.kind === "level" ? 21_000 : 22_000 + (rule.bracket ?? 5) * 2_000 + rule.shareBp / 10;
      return { free: free! + (seed === CHECKS[1] || seed === CHECKS[2] ? 0 : gain) };
    });
    const result = StudyResult.parse(await runStudy(frozen, deps));
    expect(result).toMatchObject({ verdict: "not_confirmed", confirm: { seed: CHECKS[0], pair: { lost: 10 } } });
    expect(result.winnerKey).toMatch(/^fill:b1/);
    expect(result.confirm!.failed!.map((f) => [f.seed, f.pair.lost, f.pair.meanDiff])).toEqual([[CHECKS[1], 0, "0"], [CHECKS[2], 0, "0"]]);
    expect(new Set(result.confirm!.failed!.map((f) => f.key)).size).toBe(2);
    expect(reasonsOf(result)).toEqual(["success_falls", "check_failed", "check_failed"]);
    expect(result.reasons.slice(1).every((r) => r.data["moreFail"] === false)).toBe(true);
    expect(Math.max(...deps.calls.map((c) => CHECKS.indexOf(c.input.settings.seed)))).toBe(2);
  });

  it("by success too: the choice that leaves most among equals may fail its check, and the one that funds the most is next", async () => {
    // The plan fails 300 futures. Alex at 70 saves 60 of them on every seed; at 69 as many on the search's seed, with more left, but 5 on others.
    const frozen = frozenStudy({ kind: "claiming" });
    const result = StudyResult.parse(
      await runStudy(
        frozen,
        fakeEngine(frozen, (input, k) => {
          const [a, b] = input.socialSecurity.people.map((p) => (p.mode === "estimate" ? p.claimAgeMonths / 12 : 0));
          // Futures 0, 33, 66 and on fail, 300 in all: every fifth of them is 60, every sixtieth 5 ((5 − 1)² / 5 = 3.2 < 3.84: chance).
          const nth = k / 33;
          const saves = b !== 67 ? undefined : a === 70 ? 5 : a === 69 ? (input.settings.seed === 1 ? 5 : 60) : undefined;
          return { success: !Number.isInteger(nth) || nth >= 300 || (saves !== undefined && nth % saves === 0), free: a === 69 ? 1_100 : 1_000 };
        }),
      ),
    );
    expect(result).toMatchObject({ winnerKey: "claim:p1-70-0:p2-67-0", verdict: "beats_naive", confirm: { seed: CHECKS[1], pair: { won: 60, lost: 0 }, failed: [{ key: "claim:p1-69-0:p2-67-0" }] } });
    expect(result.reasons[0]).toMatchObject({ code: "check_failed", data: { moreFail: false } });
  });

  it("nothing better: the naive plan, the closest choice named, and the reasons with their numbers", async () => {
    // Every rule gives up 40,000 of free money to save pre-tax money for heirs: behind the naive plan.
    const frozen = frozenStudy({ kind: "roth_conversion" }, { doc: (d) => void (d.rothConversions = {}) });
    const deps = fakeEngine(frozen, (input, k) => {
      const converts = input.settings.conversions.kind !== "schedule";
      return converts
        ? { free: 520_000 + (k % 3), deferred: 400_000, federalTax: 90, charges: 30, convertedReal: 1, convertingYears: 3, taxFromPreTaxYears: 2 }
        : { free: 500_000 + (k % 3), deferred: 440_000, federalTax: 100, charges: 10 };
    });
    // 500,000 + 0.78 × 440,000 = 843,200 against 520,000 + 0.78 × 400,000 = 832,000: −11,200. Break-even 1 − 20/40 = 50%.
    // All rules tie, so the first in the list is a finalist: 10,000 paths with 3 converting years, 2 of them short of cash.
    const result = StudyResult.parse(await runStudy(frozen, deps));
    expect(result).toMatchObject({ winnerKey: "none", verdict: "naive_best" });
    expect(result.breakEvenHeirBp).toBeUndefined();
    expect(result.reasons).toEqual([
      { code: "naive_leads", data: { key: "fill:b0", won: 0, lost: 0, meanDiffCents: "-1120000", seCents: "0" } },
      { code: "heir_rate_below_break_even", data: { key: "fill:b0", heirTaxBp: 2200, breakEvenBp: 5000 } },
      { code: "charges_eat_it", data: { key: "fill:b0", federalTaxDiffCents: "-1000", chargesDiffCents: "2000" } },
      { code: "tax_from_pre_tax", data: { key: "fill:b0", years: 20_000, convertingYears: 30_000 } },
      { code: "already_best", data: { key: "none" } },
    ]);
  });

  it("why a leader was not recommended: more failures, a lead the fresh paths do not repeat, a few very good futures", async () => {
    const frozen = frozenStudy({ kind: "withdrawal_order" });
    const study = async (proportional: (seed: number, k: number) => PathFigures) => {
      const figures = (input: SimInput, k: number) =>
        input.settings.withdrawalOrder.kind === "proportional" ? proportional(input.settings.seed, k) : { free: input.settings.withdrawalOrder.kind === "default" ? 1_000_000 : 990_000 };
      const { winnerKey, verdict, reasons } = StudyResult.parse(await runStudy(frozen, fakeEngine(frozen, figures)));
      return { winnerKey, verdict, reasons };
    };
    // 0 won and 20 lost: 19² / 20 = 18.05 > 3.841.
    expect(await study((_, k) => ({ free: 1_100_000, success: k >= 20 }))).toEqual({
      winnerKey: "order:default",
      verdict: "naive_best",
      reasons: [
        { code: "success_falls", data: { key: "order:proportional", won: 0, lost: 20, fresh: false } },
        { code: "naive_leads", data: { key: "order:bracket_fill:0", won: 0, lost: 0, meanDiffCents: "-1000000", seCents: "0" } },
        { code: "already_best", data: { key: "order:default" } },
      ],
    });
    expect(await study((seed) => ({ free: seed === 1 ? 1_050_000 : 1_000_000 }))).toEqual({
      winnerKey: "order:proportional",
      verdict: "not_confirmed",
      reasons: [{ code: "within_noise", data: { key: "order:proportional", won: 0, lost: 0, meanDiffCents: "0", seCents: "0", fresh: true } }],
    });
    // One path in ten gains 200,000 and the others lose 1,000: 20,000 − 900 = 19,100 on average.
    const few = await study((_, k) => ({ free: k % 10 === 0 ? 1_200_000 : 999_000 }));
    expect(few).toMatchObject({ winnerKey: "order:proportional", verdict: "mixed", reasons: [{ code: "median_not_ahead", data: { meanDiffCents: "1910000", medianDiffCents: "-100000", fresh: true } }] });
    // 500 more is under 0.1% of a million: a practical tie, so the naive plan stays.
    expect(await study(() => ({ free: 1_000_500 }))).toMatchObject({
      winnerKey: "order:default",
      reasons: [{ code: "within_noise", data: { key: "order:proportional", meanDiffCents: "50000", fresh: false } }, { code: "already_best" }],
    });
  });

  it("no pre-tax money: only the plans that need none, and the reason", async () => {
    const doc = (d: RetirementProfileDocInput) => {
      d.rothConversions = {};
      d.accounts!["a0000000-0000-4000-8000-000000000001"] = { include: false };
    };
    const frozen = frozenStudy({ kind: "roth_conversion" }, { doc });
    const result = await runStudy(frozen, fakeEngine(frozen, () => ({ free: 5 })));
    expect(result.candidates.map((c) => c.key)).toEqual(["none"]);
    expect(reasonsOf(result)).toEqual(["no_pre_tax", "already_best"]);
  });

  it("a plan that cannot run is listed with its issue; an engine fault fails the study", async () => {
    const frozen = frozenStudy({ kind: "withdrawal_order" });
    const refusing = fakeEngine(frozen, (input) => {
      if (input.settings.withdrawalOrder.kind === "proportional") throw new EngineInputError("made_up", "This order cannot run.");
      return { free: 10 };
    });
    const result = StudyResult.parse(await runStudy(frozen, refusing));
    expect(result.candidates.find((c) => c.key === "order:proportional")).toEqual({
      key: "order:proportional",
      label: { type: "order", order: { kind: "proportional", cashReserveCents: "0" } },
      status: "invalid",
      issue: { code: "made_up", severity: "error", path: "settings", message: "This order cannot run." },
      eligible: false,
      tied: false,
    });
    expect(result.candidates.filter((c) => c.status === "scored")).toHaveLength(5);
    const broken = fakeEngine(frozen, () => {
      throw new EngineInvariantError("made_up", "broken");
    });
    await expect(runStudy(frozen, broken)).rejects.toThrow(EngineInvariantError);
  });

  it("history with fixed lifetimes: every start year at once, no fresh paths, no standard error", async () => {
    const frozen = frozenStudy({ kind: "roth_conversion" }, { settings: { returnModel: { kind: "historical", cohorts: "auto" } } });
    const deps = fakeEngine(frozen, gains((key) => (key === "fill:1:-:10000:-" ? 9000 : 0)), all(69));
    const result = StudyResult.parse(await runStudy(frozen, deps));
    expect(result).toMatchObject({ winnerKey: "fill:b1", verdict: "beats_naive", notes: ["no_sampling"] });
    expect(result.confirm).toBeUndefined();
    expect(result.candidates[2]!.vsNaive!.seCents).toBeUndefined();
    expect(deps.calls.every((c) => c.from === 0 && c.to === 69)).toBe(true);
  });

  it("history with drawn lifetimes says that only those are new", async () => {
    const doc = (d: RetirementProfileDocInput) => void (d.people.p1.longevity = { mode: "mortality", sex: "female" });
    const frozen = frozenStudy({ kind: "withdrawal_order" }, { doc, settings: { returnModel: { kind: "historical", cohorts: "auto" } } });
    const result = await runStudy(frozen, fakeEngine(frozen, () => ({ free: 1 })));
    expect(result.notes).toEqual(["fresh_lifetimes_only"]);
    expect(result.confirm).toBeDefined();
  });

  it("claiming by success; a typed life expectancy is remarked on", async () => {
    // Alex at 70 funds the first 9,300 paths of 10,000, any other age 9,000.
    const frozen = frozenStudy({ kind: "claiming" });
    const claims = (input: SimInput) => input.socialSecurity.people.map((p) => (p.mode === "estimate" ? p.claimAgeMonths / 12 : 0));
    const deps = fakeEngine(frozen, (input, k) => ({ success: k % 100 < (claims(input)[0] === 70 ? 93 : 90), free: 1000 - claims(input)[1]! }));
    const result = StudyResult.parse(await runStudy(frozen, deps));
    // Every age of Sam ties with Alex at 70; the most after-tax wealth is Sam's 62.
    expect(result).toMatchObject({ winnerKey: "claim:p1-70-0:p2-62-0", naiveKey: "claim:p1-67-0:p2-67-0", verdict: "beats_naive", notes: ["fixed_life_expectancy"] });
    expect(result.confirm!.pair).toMatchObject({ won: 300, lost: 0, successDistinct: true });
    expect(result.candidates.filter((c) => c.tied).map((c) => c.key)).toHaveLength(9);
  });
});

// ---- How often a study is wrong ----

describe("trying again is not picking the lucky one", () => {
  /** A bijection of 32-bit words that mixes them well. */
  const mixed = (x: number) => {
    let a = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
    a = Math.imul(a ^ (a >>> 13), 0xc2b2ae35);
    return (a ^ (a >>> 16)) >>> 0;
  };
  const NORMAL = Float64Array.from({ length: 65_536 }, (_, i) => invNorm((i + 0.5) / 65_536));

  /**
   * `studies` order studies of 2,000 futures, each on a seed of its own. The five other orders gain `mean`
   * give or take 100,000 in a future, each by its own draw (one error of a check is 100,000 / √2,000 = 2,236), and win
   * and lose the given numbers of 2,000 futures on average. How many the first check recommends, and how many a reserve.
   */
  async function recommended(studies: number, world: (order: number) => { mean: number; won: number; lost: number }) {
    const frozen = frozenStudy({ kind: "withdrawal_order" }, { settings: { paths: 2_000 } });
    const orderOf = ({ settings: { withdrawalOrder: o } }: SimInput) => (o.kind === "default" ? 0 : o.kind === "proportional" ? 1 : 2 + o.bracket);
    const out = { first: 0, reserve: 0, orders: [] as number[] };
    for (let seed = 1; seed <= studies; seed++) {
      const figures = (input: SimInput, k: number): PathFigures => {
        const order = orderOf(input);
        const future = mixed(k ^ mixed(input.settings.seed));
        // One future in ten fails under the plan.
        const fails = future % 10 === 0;
        if (order === 0) return { free: 1_000_000, success: !fails };
        const draw = mixed(future ^ mixed(order * 7_919));
        const other = mixed(draw ^ 0x1234567) / 2 ** 32;
        const { mean, won, lost } = world(order);
        return { free: 1_000_000 + mean + 100_000 * NORMAL[draw & 65_535]!, success: fails ? other < won / 200 : other >= lost / 1_800 };
      };
      const seeded = { ...frozen, base: { ...frozen.base, settings: { ...frozen.base.settings, seed } }, source: { ...frozen.source, settings: { ...frozen.source.settings, seed } } };
      const result = await runStudy(seeded, fakeEngine(seeded, figures));
      if (result.verdict !== "beats_naive") continue;
      out[result.confirm!.seed === freshSeed(seed) ? "first" : "reserve"]++;
      out.orders.push(orderOf({ settings: { withdrawalOrder: (result.candidates.find((c) => c.key === result.winnerKey)!.label as { order: SimInput["settings"]["withdrawalOrder"] }).order } } as SimInput));
    }
    return out;
  }

  it("where nothing gains, the bound of 3 in 100 holds with room, and the reserves add next to nothing", async () => {
    const { first, reserve } = await recommended(400, () => ({ mean: 0, won: 0, lost: 0 }));
    expect(first + reserve).toBeLessThanOrEqual(12);
    expect(reserve).toBeLessThanOrEqual(2);
  }, 120_000);

  it("where every order gains and all lose futures, a reserve lets next to none through that the first check stopped", async () => {
    // 10 lost and 2 won: a check refuses about half of them.
    const { first, reserve } = await recommended(200, (order) => ({ mean: 50_000 + order * 1_000, won: 2, lost: 10 }));
    expect(first).toBeGreaterThan(40);
    expect(first).toBeLessThan(160);
    expect(reserve).toBeLessThanOrEqual(2);
  }, 120_000);

  it("where the order that gains most loses futures and another does not, the reserve finds the other", async () => {
    // 6 lost of 2,000 and none won are refused (5² = 25 > 3.84 × 6 = 23.05), 5 are not (16 < 19.2): with 6 on average a count
    // refuses somewhat more than half, so about a quarter of the studies pass the search and fail the check.
    const { reserve, orders } = await recommended(100, (order) => (order === 3 ? { mean: 60_000, won: 0, lost: 6 } : order === 4 ? { mean: 40_000, won: 0, lost: 0 } : { mean: -20_000, won: 0, lost: 0 }));
    expect(reserve).toBeGreaterThan(10);
    expect(orders.length).toBeGreaterThanOrEqual(98);
    expect(orders.filter((o) => o === 4).length).toBeGreaterThanOrEqual(reserve);
  }, 120_000);
});

// ---- The combined study ----

describe("the combined study", () => {
  it("Shapley values by hand, and whole shares that add up", () => {
    // Parts C, O, V alone 10, 20, 30; C adds 10 to anything; O and V together 44, six less than their sum.
    // C: 10 in every order. O: 20 or 14 with V already there (3 of the 6 orders): 17. V: 30 or 24: 27. In sixths: 60, 102, 162.
    const { numerators, denominator } = shapley([0n, 10n, 20n, 30n, 30n, 40n, 44n, 54n], 3);
    expect([numerators, denominator]).toEqual([[60n, 102n, 162n], 6n]);
    expect(shapley([0n], 0)).toEqual({ numerators: [], denominator: 1n });
    // 5/3 each: running totals 1.67, 3.33 and 5 round to 2, 3 and 5. Below zero the same with the sign turned.
    expect(wholeShares([5n, 5n, 5n], 3n)).toEqual([2n, 1n, 2n]);
    expect(wholeShares([-5n, -5n, -5n], 3n)).toEqual([-2n, -1n, -2n]);
  });

  /** What the parts of a plan are worth, by the choice made in each. */
  interface Parts {
    p1: number;
    p2: number;
    order: string;
    conversions: string;
    input: SimInput;
  }
  const partsOf = (input: SimInput): Parts => {
    const age = (id: string) => {
      const s = input.socialSecurity.people.find((p) => p.personId === id);
      return s?.mode === "estimate" ? s.claimAgeMonths / 12 : 0;
    };
    const rule = input.settings.conversions;
    const { withdrawalOrder: order } = input.settings;
    return {
      p1: age("p1"),
      p2: age("p2"),
      order: order.kind === "bracket_fill" ? `b${order.bracket}` : order.kind,
      conversions: rule.kind === "schedule" ? (input.rothConversions.length > 0 ? "schedule" : "none") : candidateKey({ type: "conversions", rule }),
      input,
    };
  };
  const study = async (gain: (p: Parts, k: number) => number, o: FrozenOptions & { objective?: StudyObjective; success?: (p: Parts, k: number) => boolean } = {}) => {
    const { objective = "after_tax_wealth", success = () => true, ...options } = o;
    const frozen = frozenStudy({ kind: "combined", params: { objective } }, options);
    const known = new WeakMap<SimInput, Parts>();
    const deps = fakeEngine(frozen, (input, k) => {
      const p = known.get(input) ?? partsOf(input);
      known.set(input, p);
      return { free: 1_000_000 + (k % 7) + gain(p, k), success: success(p, k) };
    });
    return { result: StudyResult.parse(await runStudy(frozen, deps)), deps, frozen };
  };
  // The fixture's plan: both claim at 67, taxable first, a listed conversion.
  const planKey = "claim:p1-67-0:p2-67-0|order:default|schedule";

  it("finds the three parts, says what each brings, and what happens under other assumptions", async () => {
    // Alex at 70 brings 10,000, proportional 20,000, filling b2 30,000, the last two together 6,000 less; every other choice loses 5,000.
    const gain = ({ p1, p2, order, conversions, input }: Parts) => {
      const [c, o, v] = [p1 === 70, order === "proportional", conversions === "fill:b2"];
      const other = (p1 !== 67 && !c ? 1 : 0) + (p2 !== 67 ? 1 : 0) + (order !== "default" && !o ? 1 : 0) + (conversions !== "schedule" && !v ? 1 : 0);
      const whole = (c ? 10_000 : 0) + (o ? 20_000 : 0) + (v ? 30_000 : 0) - (o && v ? 6_000 : 0) - 5_000 * other;
      const { charges, returnShift } = input.settings;
      // Double with returns a point up, nothing with a point down, half without charges.
      return whole * (returnShift === undefined ? 1 : returnShift.stocksBp > 0 ? 2 : 0) * (charges.irmaa ? 1 : 0.5);
    };
    const { result, deps } = await study(gain);
    const winner = "claim:p1-70-0:p2-67-0|order:proportional|fill:b2";
    expect(result).toMatchObject({ kind: "combined", winnerKey: winner, naiveKey: planKey, currentKey: planKey, verdict: "beats_naive", confirm: { seed: 2_147_483_649, paths: 10_000, pair: { meanDiff: "5400000" } } });
    expect(result.combined!.parts.map((p) => [p.part, p.alone.meanDiff, p.added.meanDiff, p.amount, p.futures])).toEqual([
      // Added to the other two: 54 − 44, 54 − 40 and 54 − 30 thousand.
      ["claiming", "1000000", "1000000", "1000000", 0],
      ["order", "2000000", "1400000", "1700000", 0],
      ["conversions", "3000000", "2400000", "2700000", 0],
    ]);
    expect(result.combined!.conditions.map((c) => [c.condition, c.status, c.pair?.meanDiff])).toEqual([["returns_up", "scored", "10800000"], ["returns_down", "scored", "0"], ["charges_off", "scored", "2700000"]]);
    // 9 × 9 claiming ages, 6 orders and the 25 first rules.
    expect(result.combined!.combinations).toBe(81 * 6 * 25);
    expect(result.combined!.tried).toBeLessThan(700);
    // Only the last round is kept, every one on the full count, the plan first and those that change less before those that change more.
    expect(result.candidates[0]!.key).toBe(planKey);
    expect(result.candidates.every((c) => c.score!.paths === 10_000 && c.stage === "final")).toBe(true);
    const changes = result.candidates.map((c) => c.key.split("|").filter((part, i) => part !== planKey.split("|")[i]).length);
    expect(changes).toEqual([...changes].sort((a, b) => a - b));
    expect(result.candidates.length).toBeLessThanOrEqual(18);
    // No path of a plan is run twice.
    const seen = new Set(deps.calls.map((c) => `${canonicalJson(c.input as never)}:${c.from}`));
    expect(seen.size).toBe(deps.calls.length);
    const last = deps.progress.at(-1)!;
    expect(last.totalPaths).toBe(last.donePaths);
    expect(deps.progress.every((p) => p.totalPaths >= p.donePaths)).toBe(true);
    expect([...new Set(deps.progress.map((p) => p.stage))]).toEqual(["screen", "refine", "final", "confirm"]);
  });

  it("two parts that only pay together are found from another start", async () => {
    // Claiming early loses 8,000 alone and so does proportional; both at 62 with proportional gain 40,000.
    const { result } = await study(({ p1, p2, order }) => {
      const early = p1 === 62 && p2 === 62;
      return early && order === "proportional" ? 40_000 : (p1 === 67 && p2 === 67 ? 0 : -8_000) + (order === "default" ? 0 : -8_000);
    });
    expect(result).toMatchObject({ winnerKey: "claim:p1-62-0:p2-62-0|order:proportional|schedule", verdict: "beats_naive" });
    // Alone −8,000 each, added to the other 48,000; together 40,000: each gets (−8,000 + 48,000) / 2 = 20,000.
    expect(result.combined!.parts.map((p) => [p.part, p.alone.meanDiff, p.added.meanDiff, p.amount])).toEqual([["claiming", "-800000", "4800000", "2000000"], ["order", "-800000", "4800000", "2000000"]]);
  });

  it("a part that is not worth it is left as the plan has it", async () => {
    // Claiming at 70 brings 10,000. Proportional adds 500: under 0.1% of the plan's million, a practical tie.
    const { result } = await study(({ p1, p2, order, conversions }) => (p1 === 70 ? 10_000 : 0) + (order === "proportional" ? 500 : 0) - (p2 === 67 ? 0 : 5_000) - (conversions === "schedule" ? 0 : 5_000));
    expect(result.winnerKey).toBe("claim:p1-70-0:p2-67-0|order:default|schedule");
    expect(result.combined!.parts.map((p) => p.part)).toEqual(["claiming"]);
    expect(result.candidates.find((c) => c.key === "claim:p1-70-0:p2-67-0|order:proportional|schedule")).toMatchObject({ tied: true });
  });

  it("the luckiest of many does not get past the fresh futures", async () => {
    // One combination looks 50,000 better on the search's seed and is worth nothing on the fresh one.
    const { result } = await study(({ p1, order, input }) => (p1 === 70 && order === "b1" ? (input.settings.seed === 1 ? 50_000 : 0) : p1 === 70 ? 100 : 0));
    expect(result).toMatchObject({ verdict: "not_confirmed", confirm: { pair: { meanDiff: "0" } } });
    expect(result.reasons).toMatchObject([{ code: "within_noise", data: { fresh: true } }]);
    expect(result.combined!.parts.reduce((s, p) => s + BigInt(p.amount), 0n)).toBe(0n);
  });

  it("a reserve of the combined study: its parts are measured on the futures of its own check, and a part it can do without is left out", async () => {
    // Filling bracket 1 brings 50,000 times the share, and with more than three quarters of the room fails 3 futures on the search's seed and 10 on
    // others; Alex at 70 brings 20,000. Proportional adds 500: less than 0.1% of the plan's million, so no version with it is worth the change.
    const share = ({ input }: Parts) => (input.settings.conversions.kind === "fill" && input.settings.conversions.bracket === 1 ? input.settings.conversions.shareBp : 0);
    const { result, deps } = await study(
      (p) => 5 * share(p) + (p.p1 === 70 ? 20_000 : 0) + (p.order === "proportional" ? 500 : 0) - (p.p2 === 67 ? 0 : 5_000) - (p.order === "default" || p.order === "proportional" ? 0 : 5_000),
      { success: (p, k) => share(p) <= 7_500 || k >= (p.input.settings.seed === 1 ? 3 : 10) },
    );
    expect(result).toMatchObject({ verdict: "beats_naive", confirm: { seed: 2_415_919_105, pair: { meanDiff: "5750000", won: 0, lost: 0 }, failed: [{ seed: 2_147_483_649, pair: { won: 0, lost: 10 } }] } });
    expect(result.winnerKey).toMatch(/^claim:p1-70-0:p2-67-0\|order:default\|fill:b1:.*s7500/);
    // 20,000 and 0.75 × 50,000 = 37,500: neither part depends on the other.
    expect(result.combined!.parts.map((p) => [p.part, p.alone.meanDiff, p.added.meanDiff, p.amount])).toEqual([["claiming", "2000000", "2000000", "2000000"], ["conversions", "3750000", "3750000", "3750000"]]);
    expect(result.combined!.conditions.every((c) => c.pair?.meanDiff === "5750000")).toBe(true);
    expect(result.candidates.every((c) => c.score!.paths === 10_000)).toBe(true);
    const changes = result.candidates.map((c) => c.key.split("|").filter((part, i) => part !== planKey.split("|")[i]).length);
    expect(changes).toEqual([...changes].sort((a, b) => a - b));
    expect(new Set(deps.calls.map((c) => `${canonicalJson(c.input as never)}:${c.from}`)).size).toBe(deps.calls.length);
    expect(deps.progress.every((p) => p.totalPaths >= p.donePaths)).toBe(true);
  });

  it("when its finalists all fail on the full count, the combined study goes on with other rules of the broad search", async () => {
    // As in the Roth study, with claiming at 70 worth 20,000 more: 5 of 2,000 futures lost pass there, 22 of 10,000 do not.
    const share = ({ input }: Parts) => (input.settings.conversions.kind === "fill" && input.settings.conversions.bracket === 1 ? input.settings.conversions.shareBp : 0);
    const last = ({ input }: Parts) => (input.settings.conversions.kind === "fill" ? (input.settings.conversions.window.lastAge ?? 74) : 0);
    const { result } = await study((p) => 5 * share(p) + (share(p) > 0 ? 10 * last(p) : 0) + (p.p1 === 70 ? 20_000 : 0), { success: (p, k) => share(p) <= 7_500 || k % 476 !== 1 });
    expect(result).toMatchObject({ verdict: "beats_naive" });
    expect(result.winnerKey).toMatch(/^claim:p1-70-0:.*\|fill:b1:.*s7500/);
    expect(result.reasons[0]).toMatchObject({ code: "success_falls", data: { won: 0, lost: 22 } });
  });

  it("nothing better: the plan as it is, with the closest and with the one that fails too many futures", async () => {
    // Bracket 1 first leaves 30,000 more and fails 1 future in 50; everything else is behind by 5,000 and more.
    const { result } = await study(
      ({ p1, p2, order, conversions }) => (order === "b0" ? 30_000 : order === "default" ? 0 : -5_000) - (p1 === 67 && p2 === 67 ? 0 : 5_000) - (conversions === "schedule" ? 0 : 5_000),
      { success: ({ order }, k) => order !== "b0" || k % 50 !== 0 },
    );
    expect(result).toMatchObject({ winnerKey: planKey, verdict: "naive_best", combined: { parts: [], conditions: [] } });
    expect(reasonsOf(result)).toEqual(["success_falls", "naive_leads", "already_best"]);
    expect(result.reasons[0]!.data).toMatchObject({ key: "claim:p1-67-0:p2-67-0|order:bracket_fill:0|schedule", won: 0, lost: 200 });
  });

  it("by success: the shares count futures", async () => {
    // The plan fails 1 in 10; Alex at 70 saves those ending in 0 and 20 of 100, proportional those ending in 40 of 100: of 10,000 paths 200 and 100.
    const saved = ({ p1, order }: Parts, k: number) => (p1 === 70 && k % 50 === 0) || (order === "proportional" && k % 100 === 40);
    const { result } = await study(() => 0, { objective: "success", success: (p, k) => k % 10 !== 0 || saved(p, k) });
    expect(result).toMatchObject({ objective: "success", verdict: "beats_naive", confirm: { pair: { won: 300, lost: 0 } } });
    expect(result.combined!.parts.map((p) => [p.part, p.alone.won, p.futures])).toEqual([["claiming", 200, 200], ["order", 100, 100]]);
  });

  it("nobody with an age to choose, nothing to convert, no charge: the rest is still searched", async () => {
    const { result } = await study(({ order }) => (order === "proportional" ? 9_000 : 0), {
      settings: { charges: chargesOff() },
      doc: (doc) => {
        for (const id of ["p1", "p2"] as const) doc.socialSecurity[id] = { mode: "receiving", monthlyCents: "200000", asOfYear: 2026, startedMonth: "2025-01" };
      },
    });
    expect(result).toMatchObject({ winnerKey: "claim|order:proportional|schedule", notes: ["no_claiming_choice"] });
    expect(result.combined!.conditions[2]).toEqual({ condition: "charges_off", status: "not_applicable", reason: "no_charges" });
  });
});

// ---- Solvers ----

describe("safe spending", () => {
  const solve = async (targetBp: number, figures: (input: SimInput, k: number) => PathFigures, paths = 10, o: FrozenOptions = {}) => {
    const frozen = frozenStudy({ kind: "safe_spending", params: { targetBp } }, o);
    const result = StudyResult.parse(await runStudy(frozen, fakeEngine(frozen, figures, all(paths))));
    if (result.answer?.kind !== "safe_spending") throw new Error("not a spending answer");
    return result.answer;
  };
  /** Path k fails above 40,000 + 5,000 k. */
  const ladder = (input: SimInput, k: number) => ({ success: spending(input) <= 40_000 + 5_000 * k });

  it("O21 ten futures that fail above 40, 45, … 85 thousand", async () => {
    // 80%: need 8, met by the thresholds from 50,000 up. Band: 1.96 × √(10 × 0.8 × 0.2) = 2.48, so 3 paths:
    // need 8 + 3, at most all 10, gives 40,000; need 5 gives 65,000.
    const at80 = await solve(8000, ladder);
    expect(at80).toMatchObject({ outcome: "found", needPaths: 8, annualCents: "5000000", band: { lowCents: "4000000", highCents: "6500000" }, nonMonotone: false });
    expect(at80.probes.find((p) => p.annualCents === "5000000")!.successPaths).toBe(8);
    expect(at80.probes.find((p) => p.annualCents === "5010000")!.successPaths).toBe(7);
    // The fixture spends 39,550 in categories and 450 without one: 40,000, funded by all ten.
    expect(at80.planAnnualCents).toBe("4000000");
    expect(at80.confirm).toMatchObject({ seed: 2_147_483_649, answer: { paths: 10, successPaths: 8 }, plan: { successPaths: 10 } });
    expect((await solve(9000, ladder)).annualCents).toBe("4500000");
    expect(await solve(9900, ladder)).toMatchObject({ needPaths: 10, annualCents: "4000000" });
  });

  it("the search goes down from a plan that spends too much, and stops at 0", async () => {
    const poor = await solve(9000, (input) => ({ success: spending(input) <= 1_234 }));
    expect(poor.annualCents).toBe("120000"); // 1,200 is funded and 1,300 is not
    expect(await solve(9000, (input) => ({ success: spending(input) === 0 }))).toMatchObject({ outcome: "found", annualCents: "0" });
    const never = await solve(9000, () => ({ success: false }));
    expect(never).toMatchObject({ outcome: "even_zero_fails" });
    expect(never.probes[0]).toMatchObject({ annualCents: "0", successPaths: 0 });
    expect(await solve(9000, () => ({}))).toMatchObject({ outcome: "beyond_search" });
  });

  it("the full count decides where the first 2,000 paths mislead", async () => {
    // Of the first 2,000 paths all fail above 60,000; of the rest, 95% are funded up to 80,000. 90% of 10,000 is
    // 9,000; above 60,000 at most 7,600 succeed, so 60,000 stands. With the first paths the rich ones, it moves.
    const cautious = await solve(9000, (input, k) => ({ success: spending(input) <= (k < 2000 ? 60_000 : 80_000) }), 10_000);
    expect(cautious.annualCents).toBe("6000000");
    const hopeful = await solve(9000, (input, k) => ({ success: spending(input) <= (k < 2000 ? 90_000 : 50_000) }), 10_000);
    expect(hopeful.annualCents).toBe("5000000");
  });

  it("O22 a gap in the ladder: the two inequalities hold, and the disorder is noted when it was seen", async () => {
    const gap = (input: SimInput, k: number) => ({ success: ladder(input, k).success && !(k === 9 && spending(input) > 47_000 && spending(input) < 48_000) });
    const answer = await solve(8000, gap);
    const count = (dollars: number) => Array.from({ length: 10 }, (_, k) => gap({ spending: { baseAnnualCents: String(dollars * 100) } } as SimInput, k)).filter((p) => p.success).length;
    const found = Number(answer.annualCents) / 100;
    expect(count(found)).toBeGreaterThanOrEqual(8);
    expect(count(found + 100)).toBeLessThan(8);
    const counts = answer.probes.map((p) => p.successPaths);
    expect(answer.nonMonotone).toBe(counts.some((n, i) => counts.slice(0, i).some((m) => m < n)));
  });

  it("the essential part follows, truncated; the rest of the plan stays", async () => {
    const essential = { overrides: { spending: { essential: { mode: "manual", annualCents: "1234567" } } } };
    const seen = new Map<string, SimInput>();
    await solve(8000, (input, k) => {
      seen.set(input.spending.baseAnnualCents, input);
      return ladder(input, k);
    }, 10, essential);
    const plan = frozenStudy({ kind: "safe_spending" }, essential).base;
    // 1,234,567 of 4,000,000: at 5,000,000 it is 1,234,567 × 5 / 4 = 1,543,208.75.
    const at = seen.get("5000000")!;
    expect(at.spending).toEqual({ ...plan.spending, baseAnnualCents: "5000000", essentialAnnualCents: "1543208" });
  });

  it("not for rules that set spending themselves, nor for a plan that spends nothing", async () => {
    const vpw = { kind: "vpw" as const, stockRealBp: 500, bondRealBp: 190, lastWithdrawalAge: 99, maxRateBp: 1000 };
    expect(await solve(9000, ladder, 10, { settings: { strategy: vpw } })).toMatchObject({ outcome: "not_applicable", reason: "rule_sets_spending", probes: [] });
    const nothing = { spending: { base: { mode: "manual", annualCents: "0" }, essential: { mode: "manual", annualCents: "0" } } };
    expect(await solve(9000, ladder, 10, { overrides: nothing })).toMatchObject({ outcome: "not_applicable", reason: "no_base_spending" });
  });
});

describe("earliest retirement", () => {
  const solve = async (rate: (age: number) => number, params: Partial<Extract<StudyQuestion, { kind: "earliest_retirement" }>["params"]> = {}, o: FrozenOptions = {}) => {
    const frozen = frozenStudy({ kind: "earliest_retirement", params: { who: "p1", ...params } }, o);
    const deps = fakeEngine(frozen, (input, k) => ({ success: k < Math.round(rate(age(input)) * 100) }));
    const result = StudyResult.parse(await runStudy(frozen, deps));
    if (result.answer?.kind !== "earliest_retirement") throw new Error("not a retirement answer");
    return { answer: result.answer, notes: result.notes, option: (key: string) => (result.answer as { options: { key: string }[] }).options.find((x) => x.key === key) };
  };
  /** Percent of futures by age: `known`, the lowest below them and the highest above. */
  const table = (known: Record<number, number>) => (a: number) => known[a] ?? (a < Number(Object.keys(known)[0]) ? 70 : 95);

  it("O23 the first age that meets the target, and whether the one before is too close to call", async () => {
    const { answer, option, notes } = await solve(table({ 60: 80, 61: 86, 62: 89.4, 63: 90.6, 64: 92 }));
    expect(answer).toMatchObject({ outcome: "age", answerKey: "p1-63", needPaths: 9000, nonMonotone: false });
    // Wilson for 8,940 of 10,000: 0.89385 ± 0.00603, up to 89.99%.
    expect(option("p1-62")).toMatchObject({ successPaths: 8940, ci95Bp: [8878, 8999], tooClose: false });
    expect(option("p1-61")).toBeDefined();
    expect(option("p1-64")).toMatchObject({ successPaths: 9200, tooClose: false });
    expect(answer.confirm).toMatchObject({ seed: 2_147_483_649, options: [{ key: "p1-62" }, { key: "p1-63", successPaths: 9060 }] });
    expect(notes).toEqual(["claiming_ages_unchanged"]);
    const close = await solve(table({ 60: 80, 61: 86, 62: 89.5, 63: 90.6, 64: 92 }));
    expect(close.option("p1-62")).toMatchObject({ tooClose: true }); // up to 90.09%
  });

  it("O24 an earlier age that also meets it wins, when the two before it do not", async () => {
    const { answer } = await solve(table({ 59: 85, 60: 88, 61: 90.2, 62: 89.9, 63: 90.5 }));
    expect(answer).toMatchObject({ outcome: "age", answerKey: "p1-61", nonMonotone: true });
  });

  it("now, never, and nobody left to retire", async () => {
    const now = await solve(() => 99);
    expect(now.answer).toMatchObject({ outcome: "now", answerKey: "now", confirm: { options: [{ key: "now" }] } });
    expect(now.answer.options[0]).toMatchObject({ now: true, ages: [{ personId: "p1", age: 51 }] });
    const never = await solve(() => 20);
    expect(never.answer).toMatchObject({ outcome: "none" });
    expect(never.answer.answerKey).toBeUndefined();
    expect(never.option("p1-75")).toMatchObject({ successPaths: 2000 });
    const retired = { people: { p1: { retirementAge: 50 } } };
    expect((await solve(() => 99, {}, { overrides: retired })).answer).toMatchObject({ outcome: "not_applicable", reason: "already_retired" });
    const alone = (doc: RetirementProfileDocInput) => {
      delete doc.people.p2;
      delete doc.socialSecurity.p2;
      delete doc.incomes!.salary_p2;
      delete doc.incomes!.pen1;
      doc.accounts!["a0000000-0000-4000-8000-000000000008"] = { owner: "p1" };
    };
    expect((await solve(() => 99, { who: "p2" }, { doc: alone })).answer).toMatchObject({ outcome: "not_applicable", reason: "no_person" });
  });

  it("an age whose plan does not resolve is shown with its issue and passed over", async () => {
    // Consulting that starts at 65 ends at retirement: with a retirement before 65 it would end before it starts.
    const doc = (d: RetirementProfileDocInput) => {
      d.people.p1.retirementAge = 67;
      d.incomes!.side = { kind: "part_time", personId: "p1", annualCents: "100000", start: { at: "age", personId: "p1", age: 65 }, end: { at: "retirement", personId: "p1" } };
    };
    const { answer, option } = await solve(() => 99, {}, { doc });
    expect(answer).toMatchObject({ outcome: "age" });
    expect(option("p1-60")).toMatchObject({ status: "invalid", issue: { code: "stream_window" }, tooClose: false });
    expect(Number(answer.answerKey!.slice(3))).toBeGreaterThanOrEqual(65);
  });
});

describe("sensitivity", () => {
  const rowsOf = async (o: FrozenOptions = {}) => {
    const frozen = frozenStudy({ kind: "sensitivity" }, o);
    const deps = fakeEngine(frozen, (input, k) => ({ success: k % 100 < 90 + (input.settings.returnShift?.stocksBp ?? 0) / 50, free: spending(input), deferred: 7 }), all(1000));
    const result = StudyResult.parse(await runStudy(frozen, deps));
    return { rows: (result.answer as { rows: { change: string }[] }).rows, calls: deps.calls, notes: result.notes, result };
  };

  it("seven runs of the same futures, one change each", async () => {
    const { rows, calls, notes } = await rowsOf();
    expect(rows.map((r) => r.change)).toEqual(["plan", "returns_up", "returns_down", "spending_up", "spending_down", "retire_earlier", "retire_later"]);
    expect(rows[0]).toEqual({ change: "plan", status: "scored", paths: 1000, successPaths: 900, endingReal: { p10: "4000700", p50: "4000700" } });
    // 100 bp moves 2 of every 100 paths: 19² / 20 = 18.05 > 3.841.
    expect(rows[1]).toMatchObject({ successPaths: 920, vsPlan: { won: 20, lost: 0, successDistinct: true } });
    expect(rows[2]).toMatchObject({ successPaths: 880, vsPlan: { won: 0, lost: 20 } });
    const [, up, down, more, less, earlier, later] = calls.map((c) => c.input);
    expect([up!.settings.returnShift, down!.settings.returnShift]).toEqual([{ stocksBp: 100, bondsBp: 100, billsBp: 100 }, { stocksBp: -100, bondsBp: -100, billsBp: -100 }]);
    // 4,000,000 and 2,400,000 × 11/10 and × 9/10.
    expect([more, less].map((i) => [i!.spending.baseAnnualCents, i!.spending.essentialAnnualCents])).toEqual([["4400000", "2640000"], ["3600000", "2160000"]]);
    const months = (i: SimInput) => i.household.people.map((p) => p.retirementMonth);
    expect([months(earlier!), months(later!)]).toEqual([["2034-06", "2038-09"], ["2036-06", "2040-09"]]);
    expect(notes).toEqual([]);
  });

  it("moves that are not possible say why", async () => {
    const shift = { stocksBp: 950, bondsBp: 0, billsBp: 0 };
    const retired = { people: { p1: { retirementAge: 50 }, p2: { retirementAge: 48 } } };
    const { rows } = await rowsOf({ overrides: retired, settings: { returnShift: shift } });
    const why = Object.fromEntries((rows as { change: string; reason?: string }[]).map((r) => [r.change, r.reason]));
    expect(why).toMatchObject({ returns_up: "return_shift_limit", retire_earlier: "already_retired", retire_later: "already_retired" });
    expect(why.returns_down).toBeUndefined();
  });
});

// ---- The charges ----

describe("the charges of a study", () => {
  const charges = { irmaa: true, aca: "current_law", stateTax: true, stateRuleSet: "current_law", taborRateCutBp: 0 } as const;
  const studyOf = (settings: Partial<RunSettings["charges"]>, state = "CO") => {
    const frozen = frozenStudy({ kind: "withdrawal_order" }, { settings: { paths: 2000, charges: { ...charges, ...settings } }, doc: (d) => void (d.state = state) });
    return runStudy(frozen, fakeEngine(frozen, (_, k) => ({ free: 1000, charges: 60 + (k % 2) * 20, irmaa: 10, stateTax: 25 + (k % 2) * 10 })));
  };

  it("averages the state tax beside IRMAA; the marketplace is what the total holds beside them", async () => {
    const { candidates } = await studyOf({});
    // Totals 60 and 80, state taxes 25 and 35, half of the paths each.
    expect(candidates[0]!.score).toMatchObject({ chargesMean: "7000", irmaaMean: "1000", stateTaxMean: "3000" });
  });

  it("names the charges the engine computes: a switch that is off, and a state without tax rules, are false", async () => {
    expect((await studyOf({})).chargesModelled).toEqual({ irmaa: true, aca: true, stateTax: true });
    expect((await studyOf({ irmaa: false, aca: "off" })).chargesModelled).toEqual({ irmaa: false, aca: false, stateTax: true });
    expect((await studyOf({}, "TX")).chargesModelled).toEqual({ irmaa: true, aca: true, stateTax: false });
    expect((await studyOf({ stateTax: false })).chargesModelled).toEqual({ irmaa: true, aca: true, stateTax: false });
  });
});

// ---- The real engine ----

describe("on the engine", () => {
  /** Every start year of the record once: a small count that is still the engine's own. */
  const historical = { returnModel: { kind: "historical", cohorts: "auto" } } as const;
  const engine = (frozen: StudyInput): StudyDeps => ({
    paths: (input) => prepare(input).paths,
    resolve: createStudyResolver(frozen.source, realPlannerEnv()),
    onProgress: () => {},
    score: (input, { from, to }) => Promise.resolve(scoreChunk(prepare(input), from, to - from)),
  });

  const short = { people: { p1: { longevity: { mode: "fixed", age: 70 } }, p2: { longevity: { mode: "fixed", age: 70 } } } };

  it("a study gives the same bytes twice, and its result is a storable document", async () => {
    const frozen = frozenStudy({ kind: "withdrawal_order" }, { settings: { paths: 2000 }, overrides: short });
    const bytes = async () => canonicalJson(StudyResult.parse(await runStudy(frozen, engine(frozen))));
    const first = await bytes();
    expect(await bytes()).toBe(first);
    const result = JSON.parse(first) as StudyResult;
    expect(result.candidates).toHaveLength(6);
    expect(result.candidates.every((c) => c.status === "scored" && c.score!.paths === 2000)).toBe(true);
    expect(result.notes.every((n) => (STUDY_NOTES as readonly string[]).includes(n))).toBe(true);
  }, 120_000);

  it("sensitivity: the plan's row is the plan's own run; more return and less spending never lose a future on net", async () => {
    const frozen = frozenStudy({ kind: "sensitivity" }, { settings: historical });
    const { answer } = await runStudy(frozen, engine(frozen));
    if (answer?.kind !== "sensitivity") throw new Error("not a sensitivity answer");
    const own = scoreChunk(prepare(frozen.base), 0, prepare(frozen.base).paths);
    expect(answer.rows[0]!.successPaths).toBe(own.success.reduce((s, v) => s + v, 0));
    const by = Object.fromEntries(answer.rows.map((r) => [r.change, r]));
    expect(answer.rows.every((r) => r.status === "scored")).toBe(true);
    expect(by.returns_up!.successPaths).toBeGreaterThanOrEqual(by.plan!.successPaths!);
    expect(by.returns_down!.successPaths).toBeLessThanOrEqual(by.plan!.successPaths!);
    expect(by.spending_down!.successPaths).toBeGreaterThanOrEqual(by.spending_up!.successPaths!);
  }, 120_000);

  it("safe spending: the answer meets the target and 100 dollars more does not", async () => {
    const frozen = frozenStudy({ kind: "safe_spending" }, { settings: historical });
    const { answer } = await runStudy(frozen, engine(frozen));
    if (answer?.kind !== "safe_spending" || answer.outcome !== "found") throw new Error("no spending answer");
    const at = (cents: number) => answer.probes.find((p) => p.annualCents === String(cents))!.successPaths;
    const found = Number(answer.annualCents);
    const { paths } = prepare(frozen.base);
    expect(answer.needPaths).toBe(Math.ceil(0.9 * paths));
    expect(at(found)).toBeGreaterThanOrEqual(answer.needPaths!);
    expect(at(found + 10_000)).toBeLessThan(answer.needPaths!);
    expect([answer.band, answer.confirm]).toEqual([undefined, undefined]);
  }, 120_000);
});
