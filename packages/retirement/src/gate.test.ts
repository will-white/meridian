import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The gates of Phase 4 and Phase 5, engine side. Phase 4 (spec "Build phases" item 4: "hand-calculated test suite passes; a
// reference scenario lands within tolerance of an independent calculator"; strategies-outputs-web
// §7.5 and §7.10 item 1; seams §11 step 31, its pure part). One file runs the whole gate:
//
// Part A, the hand-calculated suites of the four areas (the union §7.5 asks for): each suite is
// imported below, so its cases run here under their own ids, as they also do in their own file.
// Part B, the reference scenarios R1 to R4: the sheets against the independent calculator
// (`reference/reference-sheets.test.ts`, step 22a) and the calculator's expected files against the
// engine (`reference.test.ts`, step 22b); `reference/sheets.test.ts` keeps the sheets' own status.
//
// Not imported, because none of them is a hand-calculated case or a reference comparison (each runs
// in its own file): T44 (`node/pool.test.ts`, cancellation and the thread harness's errors), T45
// (`loop.properties.test.ts`, seeded random households), T46 (`determinism.test.ts`, the source
// scan) and T47 (`node/perf.test.ts`, run time).
//
// HC-D1 (the inputs design's cases 7 and 11, the resolver of build step 23) runs here from shared's
// `resolve.test.ts`, with case 6 (the contribution aggregation the fixture's baseline rests on); the
// resolver against this engine is `plannerEnv.test.ts`. The rest of the gate is not in this package:
// `apps/api/src/retirementGate.test.ts` (step 31). docs/phase-4-gate.md tells how it was met.

// Part A: tax, RMD, Social Security, limits, payroll, yields (tax-rmd-ss §7; HC-T, HC-R, HC-S).
import "./tax/compile.test.js";
import "./tax/federalTax.test.js";
import "./tax/properties.test.js";
import "./tax/penalties.test.js";
import "./tax/rothBasis.test.js";
import "./tax/rmd.test.js";
import "./tax/socialSecurity.test.js";
import "./tax/contributionLimits.test.js";
import "./tax/payroll.test.js";
import "./tax/taxDrag.test.js";
import "./tax/warnings.test.js";
import "./tax/notModelled.test.js";
import "./tax/rulesView.test.js";
import "./tax/functions.test.js";
// Part A: the engine (engine-and-returns §7; HC-E1 T19, HC-E2 T34, HC-E3 T41 and T43).
import "./units.test.js";
import "./detmath.test.js";
import "./selftest.test.js";
import "./version.test.js";
import "./data.test.js";
import "./rng.test.js";
import "./models/lognormal.test.js";
import "./models/estimate.test.js";
import "./models/fixed.test.js";
import "./models/historical.test.js";
import "./models/bootstrap.test.js";
import "./models/parametric.test.js";
import "./models/index.test.js";
import "./mortality.test.js";
import "./clock.test.js";
import "./flows.test.js";
import "./prepare.test.js";
import "./trades.test.js";
import "./loop.test.js";
import "./loop.real.test.js";
import "./aggregate.test.js";
import "./commonRandom.test.js";
import "./node/golden.test.js";
import "./facade.test.js";
// Part A: strategies, the withdrawal order, the outputs (strategies-outputs-web §7.1 to §7.3; HC-W).
import "./strategies/planned.test.js";
import "./strategies/prepare.test.js";
import "./strategies/decide.test.js";
import "./strategies/guardrails.test.js";
import "./strategies/outcome.test.js";
import "./strategies/purity.test.js";
import "./withdrawals/tiers.test.js";
import "./withdrawals/solve.test.js";
import "./withdrawals/plan.test.js";
import "./withdrawals/withdrawals.real.test.js";
import "./withdrawals/withdrawals.sweep.test.js";
import "./results/results.test.js";
// Part A: the shared pure helpers (seams §11 step 3: inputs cases 1 to 5, 14, 16, 17; OUT-1 to
// OUT-3, OUT-6, OUT-7; the VPW table), the frozen input's shape (inputs case 11, its shape) and the
// resolver (step 23: inputs cases 6 to 13 and 18, HC-D1).
import "@meridian/shared/src/retirement/bucket.test.js";
import "@meridian/shared/src/retirement/clock.test.js";
import "@meridian/shared/src/retirement/weights.test.js";
import "@meridian/shared/src/retirement/mergePatch.test.js";
import "@meridian/shared/src/retirement/freeze.test.js";
import "@meridian/shared/src/retirement/percentile.test.js";
import "@meridian/shared/src/retirement/results.test.js";
import "@meridian/shared/src/retirement/strategy.test.js";
import "@meridian/shared/src/retirement/input.test.js";
import "@meridian/shared/src/retirement/contributions.test.js";
import "@meridian/shared/src/retirement/resolve.test.js";
// Part B: R1 to R4.
import "../reference/sheets.test.js";
import "../reference/reference-sheets.test.js";
import "./reference.test.js";
// Phase 5 (docs/phase-5-plan.md §5 item 8; docs/design/phase-5/): the hand cases of the charges
// (charges.md §4.3, §5.4, §6.3, §7.4), of the orders, the conversion rules and the studies (optimizers.md
// §10.2 to §10.4), the charges in the loop and in the stored results, and the comparison's statistics.
// R5 against the calculator belongs to `reference.test.ts`, above. The studies on G1 to G4 (§5 items 1
// to 6) run on their own: they take minutes, and no hand case is in them.
import "./tax/charges/chargeData.test.js";
import "./tax/charges/irmaa.test.js";
import "./tax/charges/aca.test.js";
import "./tax/charges/co.test.js";
import "./chargesLoop.test.js";
import "./conversions.test.js";
import "./withdrawals/cliff.test.js";
import "./results/charges.test.js";
import "./node/score.test.js";
import "./studies/studies.test.js";
import "@meridian/shared/src/retirement/paired.test.js";
import "@meridian/shared/src/retirement/compare.test.js";

const SELF = new URL(import.meta.url);
const SHARED = new URL("../../shared/", import.meta.url);

/** The suites this file imports, as files (`@meridian/shared/…` is the workspace package). */
function importedSuites(): URL[] {
  const text = readFileSync(SELF, "utf8");
  return [...text.matchAll(/^import "([^"]+\.test\.js)";$/gm)].map(([, spec]) => {
    const ts = spec!.replace(/\.js$/, ".ts");
    return ts.startsWith("@meridian/shared/") ? new URL(ts.slice("@meridian/shared/".length), SHARED) : new URL(ts, SELF);
  });
}

interface Case {
  readonly name: string;
  /** Every number the test's body holds, as a value: `15340.0`, `709600n` and `"4000000"` alike. */
  readonly numbers: ReadonlySet<number>;
}

/**
 * Every `it` and `test` call that runs unconditionally (`.each` included; `.skip`, `.skipIf`, `.runIf` and `.todo`, on
 * the test or on a `describe` around it, are left out), with its name as text and the numbers in its body.
 * A table given in place, `it.each([["I1", 224000], …])("%s …")`, is one case per row: the row's first
 * text in place of `%s`, and the row's numbers with the body's.
 */
function runningCases(source: string, fileName: string): Case[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const cases: Case[] = [];
  /** `it.each([...])` → { root: "it", mods: ["each"] }; undefined for any other callee. */
  const runnerOf = (e: ts.Expression): { root: string; mods: string[] } | undefined => {
    if (ts.isIdentifier(e)) return ["it", "test", "describe"].includes(e.text) ? { root: e.text, mods: [] } : undefined;
    if (ts.isCallExpression(e)) return runnerOf(e.expression);
    if (!ts.isPropertyAccessExpression(e)) return undefined;
    const inner = runnerOf(e.expression);
    return inner && { root: inner.root, mods: [...inner.mods, e.name.text] };
  };
  const textOf = (e: ts.Expression): string | undefined => {
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isTemplateExpression(e)) return [e.head.text, ...e.templateSpans.map((s) => s.literal.text)].join(" ");
    return undefined;
  };
  const numbersIn = (node: ts.Node, out: Set<number>): Set<number> => {
    if (ts.isNumericLiteral(node)) out.add(Number(node.text));
    else if (ts.isBigIntLiteral(node)) out.add(Number(node.text.replace(/n$/, "")));
    else if (ts.isStringLiteral(node) && /^\d+(\.\d+)?$/.test(node.text)) out.add(Number(node.text));
    ts.forEachChild(node, (child) => void numbersIn(child, out));
    return out;
  };
  const visit = (node: ts.Node): void => {
    const runner = ts.isCallExpression(node) ? runnerOf(node.expression) : undefined;
    if (runner?.mods.some((m) => ["skip", "skipIf", "runIf", "todo"].includes(m))) return;
    if (runner && runner.root !== "describe" && ts.isCallExpression(node)) {
      const [first, ...rest] = node.arguments;
      const name = first === undefined ? undefined : textOf(first);
      const table = ts.isCallExpression(node.expression) ? node.expression.arguments[0] : undefined;
      const rows = table !== undefined && ts.isArrayLiteralExpression(table) && name?.startsWith("%s ") ? table.elements.filter(ts.isArrayLiteralExpression) : [];
      const numbers = (...from: ts.Node[]) => from.reduce((set, arg) => numbersIn(arg, set), new Set<number>());
      if (rows.length > 0 && name !== undefined) {
        for (const row of rows) cases.push({ name: `${row.elements[0] === undefined ? "" : (textOf(row.elements[0]) ?? "")}${name.slice(2)}`, numbers: numbers(row, ...rest) });
      } else if (name !== undefined) cases.push({ name, numbers: numbers(...rest) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return cases;
}

const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);

/**
 * The cases strategies-outputs-web §7.5 requires at least, by id: the tax, RMD and Social Security
 * hand cases; HC-E1 (T19 and the 1966 path of R3), HC-E2 (T34), HC-E3 (T41 and T43); HC-W; HC-D1
 * (the resolver's cases 7 and 11).
 */
const REQUIRED = [
  ...range("HC-T", 1, 16),
  ...range("HC-R", 1, 3),
  ...range("HC-S", 1, 3),
  "HC-E1",
  "T19",
  "T34",
  "T41",
  "T43",
  ...range("ST-", 1, 17),
  ...range("WD-", 1, 21),
  ...range("OUT-", 1, 12),
  "HC-D1",
];

/**
 * §7.5's "Expected" column: the figures that a running test named for the case must assert. HC-T15 and HC-S3
 * hold the values re-derived in `reference/sheets/hand-cases.md` (plan decision 10); HC-S2's 1,500 and
 * the claim factors are whole dollars as SSA pays them. HC-E1 is T19's ending wealth and the 1966
 * path's first year and shortfall in cents; HC-E3's results are compared, not stated, so only its
 * success count is here (the thread counts have their own check below).
 */
const FIGURES: Record<string, readonly number[]> = {
  "HC-T1": [117800, 15340],
  "HC-T2": [43900, 5020],
  "HC-T3": [47800, 5240, 51100, 8900, 1335, 6575],
  "HC-T4": [26340, 15000, 1900, 43240],
  "HC-T5": [11100, 3500, 25500],
  "HC-T6": [18150, 4500, 77350, 11729],
  "HC-T7": [7200, 147300, 21830],
  "HC-T8": [36600, 12000, 43400, 4696],
  "HC-T9": [20400, 75400, 5976, 51274, 36274, 4104.88, 13176, 1824, 273.6, 4378.48],
  "HC-T10": [266800, 216800, 36779, 7500, 1900, 46179],
  "HC-T11": [566800, 133893, 66800, 133200, 36660, 7600, 178153],
  "HC-T12": [33200, 40600, 4600, 460],
  "HC-T13": [63400, 7096],
  "HC-T14": [211400, 35932, 768700, 206583.5, 640600, 192979.25, 104050, 11974, 793650, 213290.5, 661375, 199237.75],
  "HC-T15": [37400],
  "HC-T16": [1673.75, 2000, 3752, 5000, 8752],
  "HC-R1": [4065.04],
  "HC-R2": [18867.92, 12376.24, 15625, 25000],
  "HC-R3": [2024, 2031, 2032, 2035, 2036],
  "HC-S1": [2100, 2400, 2600, 3000, 3720],
  "HC-S2": [1500, 650],
  "HC-S3": [36540, 37812],
  T19: [58561359],
  "HC-E1": [1468668, 92609712],
  T34: [29267.56, 7527.72, 1019977.21],
  T41: [1848],
  "HC-D1": [4000000, 2400000],
};

const named = (id: string) => {
  const word = new RegExp(`(^|[^A-Za-z0-9-])${id.replace(/-/g, "\\-")}(?![0-9])`);
  return (c: Case) => word.test(c.name);
};

describe("the gate covers strategies-outputs-web §7.5", () => {
  const cases = importedSuites().flatMap((url) => runningCases(readFileSync(url, "utf8"), url.pathname));

  it("every required case id names a test this file runs (a skipped test does not count)", () => {
    expect(REQUIRED.filter((id) => !cases.some(named(id)))).toEqual([]);
  });

  it("the tests of each hand case hold every figure of §7.5's expected column", () => {
    const missing = Object.entries(FIGURES).flatMap(([id, figures]) => {
      const own = cases.filter(named(id));
      return figures.filter((f) => !own.some((c) => c.numbers.has(f))).map((f) => `${id}: ${f}`);
    });
    expect(missing).toEqual([]);
    // Every tax, RMD and Social Security case has its figures listed.
    expect(REQUIRED.filter((id) => id.startsWith("HC-") && FIGURES[id] === undefined)).toEqual([]);
  });

  it("the reader leaves out tests that do not run and keeps the numbers of those that do", () => {
    const source = [
      'it("A1 runs", () => { near(x, 15340.0); expect(y).toBe(709600n); expect(z).toBe("4000000"); });',
      'it.each([[1]])("A2 %s", () => {});',
      'it.skip("A3", () => {});',
      'it.todo("A4");',
      'it.skipIf(cond)("A5", () => {});',
      'describe.skip("group", () => { it("A6", () => {}); });',
    ].join("\n");
    const read = runningCases(source, "sample.ts");
    expect(read.map((c) => c.name)).toEqual(["A1 runs", "A2 %s"]);
    const table = runningCases('it.each([["B1", 12], ["B2", 34]])("%s at %d", (_id, x) => { near(x, 56); });', "sample.ts");
    expect(table.map((c) => [c.name, [...c.numbers]])).toEqual([["B1 at %d", [12, 56]], ["B2 at %d", [34, 56]]]);
    expect([...read[0]!.numbers]).toEqual([15340, 709600, 4000000]);
  });

  it("HC-E3: the golden run is compared on pools of 1 and 4 threads (T41 (d))", () => {
    const golden = readFileSync(new URL("./node/golden.test.ts", SELF), "utf8");
    const counts = /for \(const threads of \[([\d, ]+)\]\) \{\n\s+it\(`T41 \(d\)/.exec(golden)?.[1]?.split(",").map(Number);
    expect(counts).toEqual(expect.arrayContaining([1, 4]));
  });

  it("HC-D1 is the resolver's cases 7 (spending resolution) and 11 (full resolution of the fixture), both run here", () => {
    const names = importedSuites()
      .filter((url) => url.pathname.endsWith("/retirement/resolve.test.ts"))
      .flatMap((url) => runningCases(readFileSync(url, "utf8"), url.pathname));
    for (const n of [7, 11]) expect(names.some((c) => c.name.startsWith(`${n} HC-D1 `)), `case ${n}`).toBe(true);
  });

  it("every imported suite exists, and both halves of R1 to R4's three-way agreement are imported", () => {
    const suites = importedSuites().map((u) => u.pathname);
    for (const path of suites) expect(() => readFileSync(path), path).not.toThrow();
    expect(suites.some((p) => p.endsWith("/reference/reference-sheets.test.ts"))).toBe(true);
    expect(suites.some((p) => p.endsWith("/src/reference.test.ts"))).toBe(true);
    expect(suites.length).toBeGreaterThanOrEqual(60);
  });
});

/**
 * Phase 5's hand cases by the suite that runs them, with the figures of the designs' expected columns
 * that the case's tests must hold (charges.md §4.3, §5.4, §6.3, §7.4; optimizers.md §10.2 to §10.4).
 * By suite, because the charges' ids (A1, S1, K1) are also ids of the tax area's own cases.
 */
const PHASE_5: Readonly<Record<string, Readonly<Record<string, readonly number[]>>>> = {
  "/tax/charges/irmaa.test.ts": {
    I1: [224000, 0], I2: [2378.4], I3: [5978.4], I4: [13173.6], I5: [14371.2], I6: [3985.6], I7: [5025.6], I8: [2989.2], I9: [], I10: [2989.2],
  },
  "/tax/charges/aca.test.ts": {
    A1: [21639, 24000], A2: [465.26, 23534.74], A3: [4685.06, 19314.94], A4: [7154, 16846], A5: [8846.43, 15153.57], A6: [86560.01, 24000], A7: [1075.35], A8: [14400], A9: [11964.94], A10: [], A11: [2342.53, 9657.47],
  },
  "/tax/charges/co.test.ts": { S1: [1811.2, 2028.4], S2: [1256.8, 1487.84], S3: [31200, 1372.8], S4: [865.8, 125.8], S5: [1742.05], S6: [905.6], S7: [2028.4] },
  "/withdrawals/cliff.test.ts": { K1: [44444.44], K2: [50000], K3: [67777.78], K4: [60000, 7000], K5: [62639.03], K6: [84589.84] },
  "/chargesLoop.test.ts": { H1: [10989.2, 9010.8] },
  "/facade.test.ts": { O1: [] },
  "/conversions.test.ts": {
    O8: [133000, 11600], O9: [71400], O10: [103000, 31600], O11: [133000], O12: [66500, 3620], O13: [224000, 282000, 449850], O14: [26100, 1000], O19: [93000, 40000, 133000],
  },
  "/withdrawals/tiers.test.ts": { O15: [12000, 6000, 2000], O16: [25000, 15000] },
  "/withdrawals/withdrawals.real.test.ts": { O17: [133000, 28600, 11600] },
  "/models/fixed.test.ts": { O18: [] },
  "/node/score.test.ts": { O20: [5000] },
  "/studies/studies.test.ts": { O1: [], O2: [], O5: [], O6: [], O7: [], O21: [], O22: [], O23: [], O24: [], O25: [] },
  "/retirement/paired.test.ts": { O3: [], O4: [] },
  "/retirement/compare.test.ts": { O26: [] },
};

describe("the gate covers the hand cases of Phase 5", () => {
  const suites = importedSuites();

  it("every case is named by a running test of its suite, with the figures of the design's expected column", () => {
    const missing = Object.entries(PHASE_5).flatMap(([path, wanted]) => {
      const url = suites.find((u) => u.pathname.endsWith(path));
      if (url === undefined) return [`${path} is not imported`];
      const cases = runningCases(readFileSync(url, "utf8"), url.pathname);
      return Object.entries(wanted).flatMap(([id, figures]) => {
        const own = cases.filter(named(id));
        return own.length === 0 ? [`${path} ${id}: no test`] : figures.filter((f) => !own.some((c) => c.numbers.has(f))).map((f) => `${path} ${id}: ${f}`);
      });
    });
    expect(missing).toEqual([]);
  });

  it("all of O1 to O26, I1 to I10, A1 to A11, S1 to S7 and K1 to K6", () => {
    const ids = Object.values(PHASE_5).flatMap((c) => Object.keys(c));
    expect([...range("O", 1, 26), ...range("I", 1, 10), ...range("A", 1, 11), ...range("S", 1, 7), ...range("K", 1, 6)].filter((id) => !ids.includes(id))).toEqual([]);
  });
});
