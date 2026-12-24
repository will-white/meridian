import { describe, expect, it } from "vitest";
import { assessInto, assessYear, prepareAssessYear } from "./assess.js";
import { type EngineHooks, type TaxFunctions, TAX_FUNCTIONS, createAssessment } from "./hooks.js";
import { type PreparedRun, prepare } from "./prepare.js";
import { simulateChunk } from "./simulate.js";
import { type PathState, createPathState } from "./state.js";
import { BENCH_MODELS, benchWorkloadInput, chargedBenchInput } from "./testing/index.js";
import { createEngineHooks } from "./withdrawals/index.js";

// Phase 6 step I5: a repeat of the year's last evaluation is answered from its result
// (assess.ts `assessYear`). It must change nothing but the number of evaluations.

const charged = () => chargedBenchInput(benchWorkloadInput(BENCH_MODELS.bootstrap, 200));
const inputs = {
  "the reference workload": () => benchWorkloadInput(BENCH_MODELS.parametric, 200),
  "with charges": charged,
  "with a conversion fill": () => {
    const input = charged();
    return { ...input, settings: { ...input.settings, conversions: { kind: "fill", bracket: 2, irmaaTier: 0, underAcaLimit: true, shareBp: 10_000, window: {} } as const } };
  },
};

/** 200 paths on the production hooks; `forget` clears the memory before every evaluation. */
function simulate(run: PreparedRun, forget: boolean) {
  let taxCalls = 0;
  const tax: TaxFunctions = {
    ...TAX_FUNCTIONS,
    federalTaxInto: (t, o, x, r) => {
      taxCalls++;
      TAX_FUNCTIONS.federalTaxInto(t, o, x, r);
    },
  };
  const inner = createEngineHooks();
  let ps: PathState | null = null;
  const clear = () => {
    if (forget) ps!.hasLastEval = 0;
  };
  const hooks: EngineHooks = {
    decideSpending: (view, state, out) => inner.decideSpending(view, state, out),
    planWithdrawals: (view, decision, assess, w) => {
      const converged = inner.planWithdrawals(view, decision, (x, out) => (clear(), assess(x, out)), w);
      clear();
      return converged;
    },
  };
  ps = createPathState(run, hooks, tax);
  const chunk = simulateChunk(run, 0, 200, ps);
  let pathYears = 0;
  for (const e of chunk.endIdx) pathYears += e + 1;
  return { chunk, taxCallsPerPathYear: taxCalls / pathYears };
}

describe("a repeated evaluation", () => {
  for (const [name, input] of Object.entries(inputs)) {
    it(`${name}: 200 paths are the same bit for bit with every evaluation made anew, which takes more of them`, () => {
      const run = prepare(input());
      const kept = simulate(run, false);
      const anew = simulate(run, true);
      expect(kept.chunk).toEqual(anew.chunk);
      expect(kept.taxCallsPerPathYear).toBeLessThan(anew.taxCallsPerPathYear - 0.5);
    });
  }

  /** The state in the last year of path 0 with everything `assess` reads still in place: retired, RMDs due, a taxable account. */
  const lastYear = () => {
    const run = prepare(charged());
    const ps = createPathState(run, createEngineHooks());
    simulateChunk(run, 0, 1, ps);
    return ps;
  };

  it("answers the same withdrawals from the last result, into another record too, and evaluates others", () => {
    const ps = lastYear();
    prepareAssessYear(ps);
    expect(ps.hasLastEval).toBe(0); // a drawdown year has no baseline
    const w = ps.w.map((_, a) => ps.available[a]! / 4);
    const first = createAssessment();
    const second = createAssessment();
    const fresh = createAssessment();
    assessYear(ps, w, first);
    first.taxResult[31] = 7; // a mark in a reserved slot: only a copy carries it on
    assessYear(ps, w, second);
    expect(second.taxResult[31]).toBe(7);
    second.taxResult[31] = 0;
    assessInto(ps, w, true, fresh);
    expect(second).toEqual(fresh);

    // The direct evaluation cleared the memory; another vector and a changed one are evaluated.
    expect(ps.hasLastEval).toBe(0);
    assessYear(ps, w, first);
    first.taxResult[31] = 7;
    w[0] = w[0]! + 0.01;
    assessYear(ps, w, second);
    expect(second.taxResult[31]).toBe(0);
    assessInto(ps, w, true, fresh);
    expect(second).toEqual(fresh);
  });

  it("the accumulation baseline stands for no withdrawal only without an RMD", () => {
    const ps = lastYear();
    ps.drawdown = false;
    expect(ps.rmdTotal).toBeGreaterThan(0);
    prepareAssessYear(ps);
    expect(ps.hasLastEval).toBe(0);
    ps.rmd.fill(0);
    ps.rmdTotal = 0;
    prepareAssessYear(ps);
    expect(ps.hasLastEval).toBe(1);
    const kept = createAssessment();
    const fresh = createAssessment();
    assessYear(ps, ps.zeroW, kept);
    assessInto(ps, ps.zeroW, true, fresh);
    expect(kept).toEqual(fresh);
    // Wages pay the baseline's tax, so nothing of it is in the net: −need.
    expect(kept.net).toBe(0 - ps.need);
  });
});
