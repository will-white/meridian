/**
 * What the charges and the conversion fill of Phase 5 cost (docs/phase-5-plan.md step A8;
 * docs/design/phase-5/charges.md §13; optimizers.md §9).
 *
 *   npx tsx bench/charges.ts [--paths 10000] [--rounds 5] [--threads 3] [--json]
 *
 * Two plans, each of 2,300 paths or more (garbage collections are counted over 2,000 after a warm-up
 * of 300): the reference workload with its marketplace and Medicare years (`chargedBenchInput`, 60
 * years), and R5's plan (on random returns, as its own model has one path, and with an empty Roth
 * account for the first person, without which a fill is refused). Each runs in four settings: as in
 * Phase 4 (charges off), charges on, a fill to a bracket with charges off, and a fill with charges on.
 *
 * A time alone says little on a machine that does other work, so the settings of a plan take turns:
 * every round runs each of them once, starting with another one each time. Reported are the best of
 * the rounds (the one least disturbed), its ratio to the best without charges, and in brackets the
 * median of each round's ratio to its own run without charges. Trust a ratio when the two agree.
 *
 * `assess` is measured apart, because one end-to-end time less another is mostly noise: the hook
 * repeats the year's last call `REPEATS` times and times that loop alone (a repeat writes the same
 * record again, so the run's results do not change). Its slices of `SLICE` paths take turns the same
 * way, a tenth of a second each; reported are the median and its ratio to the same plan without the
 * charge code. That code runs with the charges off too, though it stops early: off against on alone
 * would hide what it costs. A fill plans a year several times, once per
 * amount it tries: the calls per path-year are those of all of them, the most calls those of one.
 */

import { readFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { PerformanceObserver } from "node:perf_hooks";
import { SimInput, chargesOff } from "@meridian/shared";
import {
  type AssessFn,
  type EngineHooks,
  type PathState,
  type PreparedRun,
  TAX_FUNCTIONS,
  createEngineHooks,
  createPathState,
  createProductionState,
  prepare,
  simulateChunk,
} from "../src/index.js";
import { createSimPool } from "../src/node/index.js";
import { BENCH_MODELS, benchWorkloadInput, chargedBenchInput } from "../src/testing/index.js";

const REPEATS = 200;
const SLICE = 10;
const SLICES = 40;
const WARM_UP = 300;

const flag = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : Number(process.argv[i + 1]);
};
const PATHS = flag("paths", 10_000);
const ROUNDS = flag("rounds", 5);
const THREADS = flag("threads", 3);

const SETTINGS = ["off", "charges", "fill, charges off", "fill, charges on"] as const;
type Setting = (typeof SETTINGS)[number];

function variants(charged: SimInput): Record<Setting, SimInput> {
  const fill = { kind: "fill", bracket: 2, irmaaTier: 0, underAcaLimit: true, shareBp: 10_000, window: {} } as const;
  const withSettings = (s: Partial<SimInput["settings"]>): SimInput => ({ ...charged, settings: { ...charged.settings, ...s } });
  return {
    off: withSettings({ charges: chargesOff() }),
    charges: charged,
    "fill, charges off": withSettings({ charges: chargesOff(), conversions: { ...fill, irmaaTier: undefined, underAcaLimit: false } }),
    "fill, charges on": withSettings({ conversions: fill }),
  };
}

function plans(): Record<string, Record<Setting, SimInput>> {
  const r5 = SimInput.parse(JSON.parse(readFileSync(new URL("../reference/fixtures/r5.input.json", import.meta.url), "utf8")));
  const roth = r5.accounts.find((a) => a.bucket === "roth")!;
  return {
    "reference workload": variants(chargedBenchInput(benchWorkloadInput(BENCH_MODELS.bootstrap, PATHS))),
    "R5's plan": variants({ ...r5, accounts: [...r5.accounts, { ...roth, id: "roth_1", name: "roth_1", owner: "p1", balanceCents: "0" }], settings: { ...r5.settings, paths: PATHS, returnModel: SimInput.shape.settings.shape.returnModel.parse(BENCH_MODELS.parametric) } }),
  };
}

const best = (xs: readonly number[]) => Math.min(...xs);
const median = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

interface Count {
  calls: number;
  most: number;
  repeatedMs: number;
  repeated: number;
  /** The state the hook runs on: its count of the year's calls is limited, and the repeats are not the year's. */
  ps?: PathState;
}
const noCount = (): Count => ({ calls: 0, most: 0, repeatedMs: 0, repeated: 0 });

/** The production hooks, counting `assess` calls and timing `repeats` more of the year's last one. */
function counting(repeats: number, count: Count): EngineHooks {
  const inner = createEngineHooks();
  let current: AssessFn = () => undefined;
  let calls = 0;
  // The record the last call wrote to, which a repeat writes again.
  let record: Parameters<AssessFn>[1] | null = null;
  const wrapped: AssessFn = (w, out) => {
    calls++;
    record = out;
    current(w, out);
  };
  return {
    decideSpending: (view, state, out) => inner.decideSpending(view, state, out),
    planWithdrawals: (view, decision, assess, w) => {
      current = assess;
      calls = 0;
      record = null;
      const converged = inner.planWithdrawals(view, decision, wrapped, w);
      count.calls += calls;
      count.most = Math.max(count.most, calls);
      if (repeats > 0 && record !== null) {
        const t0 = performance.now();
        for (let i = 0; i < repeats; i++) {
          count.ps!.calls = 0;
          assess(w, record);
        }
        count.repeatedMs += performance.now() - t0;
        count.ps!.calls = calls;
        count.repeated += repeats;
      }
      return converged;
    },
  };
}

/** Nanoseconds per `assess` in each setting, slice by slice in turn. */
function assessTimes(runs: Record<Setting, PreparedRun>): number[][] {
  // Last, the baseline: the charges are off, so a record that stays 0 is what the code would write.
  const none = SETTINGS.length;
  const counts = [...SETTINGS, "none"].map(noCount);
  const states = counts.map((count, i) =>
    createPathState(runs[SETTINGS[i % none]!], counting(REPEATS, count), i === none ? { ...TAX_FUNCTIONS, chargesInto: () => undefined } : TAX_FUNCTIONS),
  );
  states.forEach((ps, i) => (counts[i]!.ps = ps));
  const ns: number[][] = counts.map(() => []);
  for (let slice = -5; slice < SLICES; slice++) {
    for (let j = 0; j < counts.length; j++) {
      const i = (j + slice + 5) % counts.length;
      const count = counts[i]!;
      count.repeatedMs = count.repeated = 0;
      simulateChunk(states[i]!.run, (slice + 5) * SLICE, SLICE, states[i]!);
      if (slice >= 0) ns[i]!.push((count.repeatedMs * 1e6) / count.repeated); // the first five warm up
    }
  }
  return ns;
}

function timed(run: PreparedRun, ps: PathState): { ms: number; years: number } {
  simulateChunk(run, 0, Math.min(WARM_UP, run.paths), ps);
  const t0 = performance.now();
  const s = simulateChunk(run, 0, run.paths, ps);
  const ms = performance.now() - t0;
  return { ms, years: s.endIdx.reduce((n, e) => n + e + 1, 0) };
}

async function collections(run: PreparedRun): Promise<number> {
  const ps = createProductionState(run);
  simulateChunk(run, 0, WARM_UP, ps);
  await new Promise((r) => setImmediate(r));
  const entries: PerformanceEntry[] = [];
  const observer = new PerformanceObserver((list) => entries.push(...list.getEntries()));
  observer.observe({ entryTypes: ["gc"] });
  simulateChunk(run, WARM_UP, 2000, ps);
  const end = performance.now();
  await new Promise((r) => setTimeout(r, 50));
  entries.push(...observer.takeRecords());
  observer.disconnect();
  return entries.filter((e) => e.startTime <= end).length;
}

interface Row {
  years: number;
  usPerPathYear: number;
  ratio: string;
  assessNs: number;
  assessRatio: number;
  callsPerPathYear: number;
  mostCalls: number;
  gcs: number;
  poolUsPerPathYear: number;
  poolRatio: string;
}

async function measure(inputs: Record<Setting, SimInput>): Promise<Record<Setting, Row>> {
  const runs = Object.fromEntries(SETTINGS.map((s) => [s, prepare(inputs[s])])) as Record<Setting, PreparedRun>;
  const us: Record<string, number[]> = {};
  const pool: Record<string, number[]> = {};
  const years: Record<string, number> = {};
  for (const s of SETTINGS) [us[s], pool[s]] = [[], []];
  const simPool = createSimPool({ threads: THREADS });
  try {
    await simPool.run(inputs.off);
    for (let round = 0; round < ROUNDS; round++) {
      for (let i = 0; i < SETTINGS.length; i++) {
        const s = SETTINGS[(i + round) % SETTINGS.length]!;
        const run = runs[s];
        const plain = timed(run, createProductionState(run));
        us[s]!.push((plain.ms * 1000) / plain.years);
        years[s] = plain.years;
        const t0 = performance.now();
        await simPool.run(inputs[s]);
        pool[s]!.push(((performance.now() - t0) * 1000) / plain.years);
      }
    }
  } finally {
    await simPool.close();
  }
  const ratio = (of: Record<string, number[]>, s: Setting) =>
    `${(best(of[s]!) / best(of.off!)).toFixed(2)}× (${median(of[s]!.map((x, i) => x / of.off![i]!)).toFixed(2)}×)`;
  const ns = assessTimes(runs);
  const out = {} as Record<Setting, Row>;
  for (const [i, s] of SETTINGS.entries()) {
    const count = noCount();
    const counted = simulateChunk(runs[s], 0, 2000, createPathState(runs[s], counting(0, count), TAX_FUNCTIONS));
    out[s] = {
      years: years[s]!,
      usPerPathYear: best(us[s]!),
      ratio: ratio(us, s),
      assessNs: median(ns[i]!),
      assessRatio: median(ns[i]!.map((x, k) => x / ns[SETTINGS.length]![k]!)),
      callsPerPathYear: count.calls / counted.endIdx.reduce((n, e) => n + e + 1, 0),
      mostCalls: count.most,
      gcs: await collections(runs[s]),
      poolUsPerPathYear: best(pool[s]!),
      poolRatio: ratio(pool, s),
    };
  }
  return out;
}

const before = loadavg()[0]!;
const report: Record<string, Record<Setting, Row>> = {};
const measured = plans();
// A plan the engine refuses should say so before the minutes of the first one.
for (const inputs of Object.values(measured)) for (const s of SETTINGS) prepare(inputs[s]);
for (const [name, inputs] of Object.entries(measured)) report[name] = await measure(inputs);
if (process.argv.includes("--json")) console.log(JSON.stringify(report));
else {
  console.log(`Node ${process.version}, ${availableParallelism()} processors, load ${before.toFixed(1)} before and ${loadavg()[0]!.toFixed(1)} after; ${PATHS} paths, ${ROUNDS} rounds`);
  for (const [name, rows] of Object.entries(report)) {
    for (const [s, r] of Object.entries(rows)) {
      console.log(
        `${name}, ${s}: ${r.years} path-years; ${r.usPerPathYear.toFixed(2)} µs per path-year, ${r.ratio}; assess ${r.assessNs.toFixed(0)} ns, ${r.assessRatio.toFixed(2)}×, ` +
          `${r.callsPerPathYear.toFixed(2)} calls per path-year, at most ${r.mostCalls} for one plan of a year; ${r.gcs} GCs in 2,000 paths; ${THREADS} threads ${r.poolUsPerPathYear.toFixed(2)} µs wall, ${r.poolRatio}`,
      );
    }
  }
}
