import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import { account, balanceSnapshot, planStudy, type Db } from "@meridian/db";
import { DATA_VERSION, ENGINE_VERSION, realPlannerEnv } from "@meridian/retirement";
import { createSimPool, DEV_THREAD_ENTRY, type SimOutput } from "@meridian/retirement/node";
import {
  canonicalJson,
  createStudyResolver,
  defaultRunSettings,
  inputHash,
  ProfileResponse,
  RETIREMENT_API_PREFIX,
  retirementPatch,
  RunRequestResponse,
  SAFE_SPENDING_KEY,
  ScenarioInputResponse,
  ScenarioView,
  SimInput,
  SimRunDetail,
  StudyDetail,
  StudyInput,
  StudyRequestResponse,
  type PairedDifference,
  type RetirementProfileDocInput,
  type RunSettingsInput,
  type StudyQuestion,
  type StudyResult,
  type StudyVerdict,
} from "@meridian/shared";
import { createTestApp, signInOwner, TEST_DATABASE_URL, type TestApp } from "./test/helpers.js";

/**
 * The Phase 5 gate (docs/phase-5-plan.md §5; docs/design/phase-5/optimizers.md §13): "optimizer
 * results reproduce under a fixed seed and beat the naive strategy on the test scenarios, or the
 * result explains why not".
 *
 * The named households are typed in as an owner would: accounts and a profile, then studies asked
 * through the API and run by the worker's own queue runner on the real engine. What a study says is
 * then checked without the studies' code: the choice is saved as a scenario, and plain simulations
 * of the two frozen plans give the counts, the paired differences, the verdict and the numbers of
 * each reason again, with the statistics written out in this file.
 *
 * The households were fixed before any of them was run with charges, from the design's table and the
 * prototype behind it (§10.1). None is tuned until it wins: a household that stops beating the naive
 * plan must explain itself, which `checkReasons` verifies. docs/phase-5-gate.md holds the figures.
 *
 * `GATE=full` runs all of it, about a quarter of an hour on four processors; run it alone. Without
 * it only G2 and G4 run (about three minutes), so that every `pnpm test:db` still puts a study of
 * each comparison kind through the whole chain. `GATE_OUT=file` writes the figures as JSON.
 */

const R = RETIREMENT_API_PREFIX;
const WHOLE_GATE = process.env["GATE"] === "full";
/** The plan starts in January 2027. */
const NOW = new Date("2027-01-04T18:00:00Z");
/** The last trading day before it: an investment account's later balance would not count yet. */
const BALANCES = "2026-12-31";
const THREADS = 3;
const FULL = 10_000;
const LONG = 1_800_000;
const INLINE_WORKER = fileURLToPath(new URL("./test/drainInline.ts", import.meta.url));
/** Two-sided 95%, typed here on purpose: the shared constant is one of the things under test. */
const Z = 1.959963984540054;

// ---- The households ----

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dollars = (n: number) => String(n * 100);

interface GateAccount {
  id: string;
  name: string;
  type: "ira" | "roth" | "brokerage" | "savings";
  dollars: number;
  owner?: "p1" | "p2";
  basis?: number;
}
interface Household {
  accounts: GateAccount[];
  doc: Omit<RetirementProfileDocInput, "accounts" | "schemaVersion" | "state" | "allocation">;
}

const TREATMENT = { ira: "pre_tax", roth: "roth", brokerage: "taxable", savings: "none" } as const;
/** 60% stocks, 40% bonds, in every invested account. */
const SIXTY_FORTY = { us_stock: 6000, intl_stock: 0, bonds: 4000, cash: 0, real_estate: 0, other: 0 };

const retired = (name: string, birthYear: number, longevity: RetirementProfileDocInput["people"]["p1"]["longevity"]) => ({
  name,
  birthYear,
  birthMonth: 1,
  retirementAge: 2027 - birthYear,
  longevity,
});
const benefit = (monthly: number, years: number) => ({ mode: "estimate" as const, monthlyAtFraCents: dollars(monthly), asOfYear: 2027, claimAge: { years, months: 0 } });
const spending = (base: number, essential = base) => ({
  base: { mode: "manual" as const, annualCents: dollars(base) },
  essential: { mode: "manual" as const, annualCents: dollars(essential) },
  healthcare: {},
  longTermCare: {},
});

/** "Large IRA": a couple of 62 with two million before tax and years of low income ahead. */
const G1: Household = {
  accounts: [
    { id: id(11), name: "IRA one", type: "ira", dollars: 1_600_000, owner: "p1" },
    { id: id(12), name: "IRA two", type: "ira", dollars: 400_000, owner: "p2" },
    { id: id(13), name: "Roth one", type: "roth", dollars: 50_000, owner: "p1", basis: 50_000 },
    { id: id(14), name: "Roth two", type: "roth", dollars: 10_000, owner: "p2", basis: 10_000 },
    { id: id(15), name: "Brokerage", type: "brokerage", dollars: 700_000, basis: 500_000 },
    { id: id(16), name: "Savings", type: "savings", dollars: 50_000 },
  ],
  doc: {
    people: { p1: retired("One", 1965, { mode: "fixed", age: 92 }), p2: retired("Two", 1965, { mode: "fixed", age: 94 }) },
    socialSecurity: { p1: benefit(3_200, 70), p2: benefit(1_600, 67) },
    spending: spending(100_000, 60_000),
  },
};

/** "Roth and IRA": one person with enough in each kind of account for the order to matter. */
const G2: Household = {
  accounts: [
    { id: id(21), name: "IRA", type: "ira", dollars: 1_200_000 },
    { id: id(22), name: "Roth", type: "roth", dollars: 600_000, basis: 600_000 },
    { id: id(23), name: "Brokerage", type: "brokerage", dollars: 100_000, basis: 100_000 },
    { id: id(24), name: "Savings", type: "savings", dollars: 20_000 },
  ],
  doc: { people: { p1: retired("One", 1965, { mode: "fixed", age: 92 }) }, socialSecurity: { p1: benefit(3_000, 67) }, spending: spending(80_000) },
};

/** "Tight couple": claims at 62 and 62, lives as long as the table says. */
const G3: Household = {
  accounts: [
    { id: id(31), name: "IRA", type: "ira", dollars: 700_000, owner: "p1" },
    { id: id(32), name: "Roth one", type: "roth", dollars: 100_000, owner: "p1", basis: 100_000 },
    { id: id(33), name: "Roth two", type: "roth", dollars: 10_000, owner: "p2", basis: 10_000 },
    { id: id(34), name: "Brokerage", type: "brokerage", dollars: 300_000, basis: 200_000 },
    { id: id(35), name: "Savings", type: "savings", dollars: 30_000 },
  ],
  doc: {
    people: { p1: retired("One", 1965, { mode: "mortality", sex: "male" }), p2: retired("Two", 1967, { mode: "mortality", sex: "female" }) },
    socialSecurity: { p1: benefit(2_800, 62), p2: benefit(1_200, 62) },
    spending: spending(80_000, 50_000),
  },
};

/** "Modest": one person with a small IRA whose heirs pay little tax. */
const G4: Household = {
  accounts: [
    { id: id(41), name: "IRA", type: "ira", dollars: 250_000 },
    { id: id(42), name: "Roth", type: "roth", dollars: 10_000, basis: 10_000 },
    { id: id(43), name: "Brokerage", type: "brokerage", dollars: 150_000, basis: 150_000 },
    { id: id(44), name: "Savings", type: "savings", dollars: 20_000 },
  ],
  doc: { people: { p1: retired("One", 1965, { mode: "fixed", age: 92 }) }, socialSecurity: { p1: benefit(2_500, 67) }, spending: spending(45_000) },
};

function profileDoc({ accounts, doc }: Household): RetirementProfileDocInput {
  const settings = accounts.map((a) => [
    a.id,
    {
      ...(a.owner === undefined ? {} : { owner: a.owner }),
      ...(a.type === "savings" ? {} : { allocation: SIXTY_FORTY }),
      ...(a.basis === undefined ? {} : a.type === "roth" ? { rothContributionBasisCents: dollars(a.basis) } : { basisCents: dollars(a.basis) }),
    },
  ]);
  return { schemaVersion: 2, state: "CO", allocation: {}, accounts: Object.fromEntries(settings) as RetirementProfileDocInput["accounts"], ...doc };
}

const settings = (o: Partial<RunSettingsInput> = {}): RunSettingsInput => ({ ...defaultRunSettings(), paths: FULL, seed: 1, ...o });

// ---- The household's app: the API, the worker's runner, and what a study says ----

interface WorkerRunner {
  drainQueue(ctx: { db: Db; config: Record<string, unknown>; client: Record<string, never>; now: () => Date; log: Record<"info" | "warn" | "error", (m: string) => void> }): Promise<number>;
}

function parsed<T extends z.ZodTypeAny>(schema: T, res: LightMyRequestResponse, status = 200): z.infer<T> {
  expect(res.statusCode, res.body.slice(0, 400)).toBe(status);
  const result = schema.safeParse(res.json());
  expect(result.success, `${res.body.slice(0, 400)} ${JSON.stringify(result.error?.issues ?? [])}`).toBe(true);
  return result.data as z.infer<T>;
}

/** The figures of docs/phase-5-gate.md. */
const figures: Record<string, unknown> = {};

/**
 * What each study answered under this engine and these data: the digest over every scored path, and
 * the choice. They hold a study to its answer across machines and days, where running it twice holds
 * it only to itself. A new ENGINE_VERSION or DATA_VERSION may move them: then read the new figures,
 * say in docs/phase-5-gate.md what moved and why, and write them here. Under the same versions a
 * changed digest is a defect.
 */
const PINNED_UNDER = { engine: "2.0.0", data: "2026.12.0" };
const PINNED: Record<string, [digest: string, choice: string]> = {
  "G1 roth": ["82a8a6ce", "fill:b3:t0:s7500"],
  "G1 roth, seed 12345": ["0e8eda8a", "fill:b3:t0:s7500"],
  "G1 order": ["4e8dc226", "order:proportional"],
  "G1m roth": ["d6a22b9a", "fill:b1:aca:to77"],
  "G2 order": ["5e5a993e", "order:bracket_fill:1"],
  "G3 claiming": ["2e5fff37", "claim:p1-69-0:p2-62-0"],
  "G3 claiming, seed 12345": ["4a742fab", "claim:p1-70-0:p2-62-0"],
  "G3 claiming, asked again": ["2e68cad6", "claim:p1-69-0:p2-62-0"],
  "G3 roth": ["d8fcec80", "level:3400000"],
  "G3 safe spending": ["c684981b", "7710000"],
  "G3 safe spending, seed 12345": ["ffbc6e0d", "7710000"],
  "G3w earliest retirement": ["6e8c49bc", "p1-63:p2-61"],
  "G4 roth": ["c0234d92", "fill:b0:s5000"],
};
function expectPinned(name: string, r: StudyResult): void {
  const choice = r.answer === undefined ? r.winnerKey : r.answer.kind === "safe_spending" ? r.answer.annualCents : r.answer.kind === "earliest_retirement" ? (r.answer.answerKey ?? "none") : "";
  expect({ engine: ENGINE_VERSION, data: DATA_VERSION }, "the pinned answers belong to these versions").toEqual(PINNED_UNDER);
  expect([r.digest, choice], name).toEqual(PINNED[name]);
}

interface Answer {
  studyId: string;
  scenarioId: string;
  result: StudyResult;
  input: StudyInput;
  seconds: number;
}

class Gate {
  private constructor(
    readonly t: TestApp,
    readonly runner: WorkerRunner,
    readonly planId: string,
    readonly doc: RetirementProfileDocInput,
    private readonly revision: number,
  ) {}
  private names = 0;
  private readonly logs: string[] = [];

  static async open(household: Household, o: Partial<RunSettingsInput> = {}): Promise<Gate> {
    // By its file: the API does not depend on the worker app.
    const runner = (await import(/* @vite-ignore */ new URL("../../worker/src/runner.ts", import.meta.url).pathname)) as WorkerRunner;
    const t = await createTestApp({ now: () => NOW });
    const rows = household.accounts.map((a) => ({ ...a, cents: BigInt(dollars(a.dollars)) }));
    await t.db.db.insert(account).values(rows.map((a) => ({ id: a.id, name: a.name, type: a.type, taxTreatment: TREATMENT[a.type], onBudget: a.type === "savings", balanceCents: a.cents, balanceDate: BALANCES })));
    await t.db.db.insert(balanceSnapshot).values(rows.map((a) => ({ accountId: a.id, date: BALANCES, balanceCents: a.cents, source: "manual" as const })));
    await signInOwner(t);
    const doc = profileDoc(household);
    const profile = parsed(ProfileResponse, await t.call({ method: "PUT", url: `${R}/profile`, payload: { doc, expectedRevision: 0 } }));
    expect(profile.issues.filter((i) => i.severity === "error")).toEqual([]);
    const plan = parsed(ScenarioView, await t.call({ method: "POST", url: `${R}/scenarios`, payload: { name: "Plan", settings: settings(o) } }), 201);
    const gate = new Gate(t, runner, plan.id, doc, profile.revision);
    // Every account is in the plan with its balance and mix, and the plan is the one of the design's table.
    const { input } = await gate.inputOf(plan.id);
    const bucket = { ira: "pre_tax", roth: "roth", brokerage: "taxable", savings: "cash" } as const;
    expect(new Map(input.accounts.map((a) => [a.id, [a.bucket, a.balanceCents]]))).toEqual(new Map(household.accounts.map((a) => [a.id, [bucket[a.type], dollars(a.dollars)]])));
    for (const a of input.accounts) if (a.bucket !== "cash") expect(a.allocation, a.name).toEqual(SIXTY_FORTY);
    expect(input.plan).toMatchObject({ startMonth: "2027-01", firstYearMonths: 12 });
    expect(input.household.people.every((p) => p.retirementMonth === "2027-01")).toBe(true);
    expect(input.settings).toMatchObject({ seed: 1, paths: FULL, returnModel: { kind: "bootstrap", meanBlockYears: 10 }, charges: { irmaa: true, aca: "current_law", stateTax: true }, conversions: { kind: "schedule" }, withdrawalOrder: { kind: "default" } });
    expect(input.rothConversions).toEqual([]);
    return gate;
  }

  close(): Promise<void> {
    return this.t.cleanup();
  }

  /** The same household with other choices. */
  async scenario(o: { doc?: RetirementProfileDocInput; settings?: Partial<RunSettingsInput> }): Promise<string> {
    const payload = { name: `Scenario ${++this.names}`, settings: settings(o.settings), ...(o.doc === undefined ? {} : { doc: o.doc, profileRevision: this.revision }) };
    return parsed(ScenarioView, await this.t.call({ method: "POST", url: `${R}/scenarios`, payload }), 201).id;
  }

  /** The worker's turn: every due job, on three threads here or inline in a process of its own. */
  private async drain(threads: number): Promise<void> {
    if (threads === 0) {
      const url = new URL(TEST_DATABASE_URL!);
      url.pathname = `/${this.t.db.databaseName}`;
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--import", "tsx", INLINE_WORKER, NOW.toISOString()], { env: { ...process.env, DATABASE_URL: url.href } });
      this.logs.push(stdout, stderr);
      return;
    }
    const log = (m: string) => void this.logs.push(m);
    const config = {
      databaseUrl: "unused",
      secretsKey: "unused",
      workerId: "gate-worker",
      syncIntervalHours: 6,
      pollIntervalMs: 10,
      initialWindowDays: 93,
      overlapDays: 7,
      requestTimeoutMs: 5000,
      retirement: { threads, threadEntry: DEV_THREAD_ENTRY, runMaxMs: LONG, studyMaxMs: LONG },
    };
    await this.runner.drainQueue({ db: this.t.db.db, config, client: {}, now: () => NOW, log: { info: log, warn: log, error: log } });
  }

  async ask(scenarioId: string, question: StudyQuestion, threads = THREADS): Promise<Answer> {
    const asked = parsed(StudyRequestResponse, await this.t.call({ method: "POST", url: `${R}/scenarios/${scenarioId}/studies`, payload: { ...question, force: true } }), 202);
    expect(asked).toMatchObject({ created: true, reused: false });
    await this.drain(threads);
    const study = parsed(StudyDetail, await this.t.call({ method: "GET", url: `${R}/studies/${asked.study.id}` }));
    expect(study, this.logs.slice(-5).join("\n")).toMatchObject({ status: "done", engineVersion: ENGINE_VERSION, current: true, errorCode: null });
    const [row] = await this.t.db.db.select({ input: planStudy.input }).from(planStudy).where(eq(planStudy.id, study.id));
    return { studyId: study.id, scenarioId, result: study.result!, input: StudyInput.parse(row!.input), seconds: study.durationMs! / 1000 };
  }

  /** Gate item 1: the question asked twice, on three threads and inline, gives the same document. */
  async askTwice(name: string, scenarioId: string, question: StudyQuestion): Promise<Answer> {
    const threaded = await this.ask(scenarioId, question, THREADS);
    const inline = await this.ask(scenarioId, question, 0);
    expect(inline.studyId).not.toBe(threaded.studyId);
    expect(canonicalJson(inline.result)).toBe(canonicalJson(threaded.result));
    figures[name] = { seconds: threaded.seconds, inlineSeconds: inline.seconds, result: threaded.result };
    expectPinned(name, threaded.result);
    return threaded;
  }

  /** The question under a third seed. */
  async askSeed12345(name: string, question: StudyQuestion): Promise<Answer> {
    const answer = await this.ask(await this.scenario({ settings: { seed: 12345 } }), question);
    figures[`${name}, seed 12345`] = { seconds: answer.seconds, result: answer.result };
    expectPinned(`${name}, seed 12345`, answer.result);
    return answer;
  }

  async inputOf(scenarioId: string): Promise<{ input: SimInput; hash: string }> {
    const res = parsed(ScenarioInputResponse, await this.t.call({ method: "GET", url: `${R}/scenarios/${scenarioId}/input` }));
    return { input: SimInput.parse(res.input), hash: res.inputHash! };
  }

  /** A choice of a study saved as a scenario, and the plan the scenario freezes. */
  async save({ studyId }: Answer, candidateKey: string): Promise<{ scenarioId: string; input: SimInput; hash: string }> {
    const saved = parsed(ScenarioView, await this.t.call({ method: "POST", url: `${R}/studies/${studyId}/apply`, payload: { candidateKey, name: `Saved ${++this.names}` } }), 201);
    return { scenarioId: saved.id, ...(await this.inputOf(saved.id)) };
  }

  /** A scenario's own run, through the API and the worker. */
  async run(scenarioId: string): Promise<SimRunDetail> {
    const asked = parsed(RunRequestResponse, await this.t.call({ method: "POST", url: `${R}/scenarios/${scenarioId}/runs`, payload: { refresh: false } }), 202);
    await this.drain(THREADS);
    const run = parsed(SimRunDetail, await this.t.call({ method: "GET", url: `${R}/runs/${asked.run.id}` }));
    expect(run, this.logs.slice(-5).join("\n")).toMatchObject({ status: "done", paths: FULL });
    // Every year's taxes and charges were solved for (plan decision 12).
    expect(run.warnings.map((w) => w.code)).not.toContain("grossup_not_converged");
    return run;
  }
}

// ---- The same figures again, from plain simulations ----

const pool = createSimPool({ threads: THREADS, threadEntry: DEV_THREAD_ENTRY });
const simulate = (input: SimInput, o: { seed?: number; paths?: number } = {}): Promise<SimOutput> =>
  pool.run({ ...input, settings: { ...input.settings, seed: o.seed ?? input.settings.seed, paths: o.paths ?? FULL } }, { maxRunMs: LONG });

const funded = (o: SimOutput): boolean[] => Array.from(o.depletionYear, (year) => year === -1);
/** What each future leaves after the heirs' tax, in cents. */
const afterTax = (o: SimOutput, heirTaxBp: number): number[] => Array.from(o.endingRealCents, (all, k) => Number(all) - (Number(o.endingDeferredRealCents![k]) * heirTaxBp) / 10_000);
/** That, plus everything spent. */
const income = (o: SimOutput, heirTaxBp: number): number[] => afterTax(o, heirTaxBp).map((v, k) => v + Number(o.lifetimeSpendingRealCents[k]));
const mean = (v: readonly number[]) => v.reduce((s, x) => s + x, 0) / v.length;
const meanCents = (v: ArrayLike<bigint>) => mean(Array.from(v, Number));

interface Compared {
  won: number;
  lost: number;
  mean: number;
  se: number;
  median: number;
}

/** B against A: optimizers.md §2.2 written out (the text's formulas, not `paired.ts`). */
function compare(a: SimOutput, b: SimOutput, amounts: (o: SimOutput) => number[]): Compared {
  const [okA, okB, xA, xB] = [funded(a), funded(b), amounts(a), amounts(b)];
  const n = okA.length;
  const d = xB.map((x, k) => x - xA[k]!);
  const m = mean(d);
  const se = Math.sqrt((d.reduce((s, x) => s + x * x, 0) - n * m * m) / (n * (n - 1)));
  return {
    won: okB.filter((ok, k) => ok && !okA[k]).length,
    lost: okA.filter((ok, k) => ok && !okB[k]).length,
    mean: m,
    se,
    median: [...d].sort((x, y) => x - y)[Math.ceil(n / 2) - 1]!,
  };
}

/** McNemar's test with the continuity correction. */
const successDiffers = ({ won, lost }: { won: number; lost: number }): boolean => Math.max(Math.abs(won - lost) - 1, 0) ** 2 > Z * Z * (won + lost);
const failsMore = (c: { won: number; lost: number }): boolean => successDiffers(c) && c.lost > c.won;

/** §2.4's table. */
function verdictFrom(c: Compared, byShare: boolean): StudyVerdict {
  if (byShare) return successDiffers(c) && c.won > c.lost ? "beats_naive" : "not_confirmed";
  if (!(c.mean > Z * c.se) || failsMore(c)) return "not_confirmed";
  return c.median > 0 ? "beats_naive" : "mixed";
}

/** The stored cents of a path are rounded, the study's dollars are not: a mean or a median may differ by a cent or two. */
const near = (cents: string | undefined, value: number, what: string) => expect(Math.abs(Number(cents) - value), `${what}: ${cents} against ${value}`).toBeLessThanOrEqual(2);

function expectPair(pair: Pick<PairedDifference, "won" | "lost" | "meanDiff" | "medianDiff" | "seCents">, c: Compared, what: string): void {
  expect([pair.won, pair.lost], what).toEqual([c.won, c.lost]);
  near(pair.meanDiff, c.mean, `${what}, mean`);
  near(pair.seCents, c.se, `${what}, standard error`);
  near(pair.medianDiff, c.median, `${what}, median`);
}

const freshOf = (seed: number) => (seed >= 2 ** 31 ? seed - 2 ** 31 : seed + 2 ** 31);

/**
 * Gate items 2, 3 and 6 for a comparison: the winner, saved as a scenario, is run on its own and
 * gives the study's figures; the fresh paths, simulated again, give the verdict; the winner does not
 * fail distinguishably more often; and a study without `beats_naive` explains itself.
 */
async function checkComparison(gate: Gate, name: string, answer: Answer): Promise<StudyVerdict> {
  const { result } = answer;
  const heirs = result.heirTaxBp;
  const byShare = result.objective === "success";
  const amounts = (o: SimOutput) => (result.objective === "lifetime_income" ? income(o, heirs) : afterTax(o, heirs));
  const candidate = (key: string) => result.candidates.find((c) => c.key === key)!;
  const winner = candidate(result.winnerKey!);
  const confirm = result.confirm!;
  const { seed } = answer.input.base.settings;

  // The household's profile holds no conversions and the default order, so its plan is the naive one.
  expect(result.naiveKey).toBe(result.currentKey);
  const naiveInput = (await gate.inputOf(answer.scenarioId)).input;
  const saved = await gate.save(answer, winner.key);

  const run = await gate.run(saved.scenarioId);
  expect(winner.score!.paths).toBe(FULL);
  expect(run.successPaths).toBe(winner.score!.successPaths);
  const { p10, p50, mean: average } = run.summary!.endingAfterTaxReal!;
  expect({ p10, p50, mean: average }).toEqual(winner.score!.afterTaxReal);

  const fresh = { naive: await simulate(naiveInput, { seed: freshOf(seed) }), winner: await simulate(saved.input, { seed: freshOf(seed) }) };
  expect(confirm).toMatchObject({ seed: freshOf(seed), paths: FULL });
  expect([confirm.naive.successPaths, confirm.winner.successPaths]).toEqual([fresh.naive.successPaths, fresh.winner.successPaths]);
  const decisive = compare(fresh.naive, fresh.winner, amounts);
  expectPair(confirm.pair, decisive, `${name}, fresh paths`);
  const verdict = winner.key === result.naiveKey ? "naive_best" : verdictFrom(decisive, byShare);
  expect(result.verdict).toBe(verdict);
  expect(failsMore(decisive), `${name}: the recommended plan fails more often`).toBe(false);

  if (verdict !== "beats_naive") {
    expect(result.reasons.filter((r) => r.code !== "already_best").length, `${name} explains itself`).toBeGreaterThan(0);
  }
  await checkReasons(gate, name, answer, naiveInput, fresh, amounts);
  return verdict;
}

/** The numbers of every reason, from plain simulations of the plan it names and of the naive one. */
async function checkReasons(gate: Gate, name: string, answer: Answer, naiveInput: SimInput, fresh: { naive: SimOutput; winner: SimOutput }, amounts: (o: SimOutput) => number[]): Promise<void> {
  const { result } = answer;
  const saved = new Map<string, SimInput>();
  const outputs = async (key: string): Promise<[SimOutput, SimOutput]> => {
    const { paths } = result.candidates.find((c) => c.key === key)!.score!;
    if (!saved.has(key)) saved.set(key, (await gate.save(answer, key)).input);
    return [await simulate(naiveInput, { paths }), await simulate(saved.get(key)!, { paths })];
  };
  for (const { code, data } of result.reasons) {
    const what = `${name}, ${code}`;
    if (code === "already_best") {
      expect(data["key"], what).toBe(result.currentKey);
      continue;
    }
    expect(typeof data["key"], what).toBe("string");
    const key = data["key"] as string;
    const [a, b] = data["fresh"] === true ? [fresh.naive, fresh.winner] : await outputs(key);
    const c = compare(a, b, amounts);
    if (data["won"] !== undefined) expect([data["won"], data["lost"]], what).toEqual([c.won, c.lost]);
    if (data["meanDiffCents"] !== undefined) near(data["meanDiffCents"] as string, c.mean, what);
    if (data["seCents"] !== undefined) near(data["seCents"] as string, c.se, what);
    if (data["medianDiffCents"] !== undefined) near(data["medianDiffCents"] as string, c.median, what);
    const deferred = meanCents(b.endingDeferredRealCents!) - meanCents(a.endingDeferredRealCents!);
    const free = meanCents(b.endingRealCents) - meanCents(a.endingRealCents) - deferred;
    switch (code) {
      case "success_falls":
        expect(failsMore(c), what).toBe(true);
        break;
      case "naive_leads":
        if (result.objective === "success") expect(c.lost, what).toBeGreaterThanOrEqual(c.won);
        else expect(c.mean, what).toBeLessThanOrEqual(0);
        break;
      case "median_not_ahead":
        expect(c.mean, what).toBeGreaterThan(0);
        expect(c.median, what).toBeLessThanOrEqual(0);
        break;
      case "heir_rate_below_break_even": {
        const breakEven = (1 + free / deferred) * 10_000;
        expect(Math.abs((data["breakEvenBp"] as number) - breakEven), what).toBeLessThanOrEqual(1);
        expect(deferred, what).toBeLessThan(0);
        expect(result.heirTaxBp, what).toBeLessThan(breakEven);
        break;
      }
      case "charges_eat_it": {
        const federal = meanCents(b.lifetimeTaxRealCents) - meanCents(a.lifetimeTaxRealCents);
        const charges = meanCents(b.lifetimeChargesRealCents!) - meanCents(a.lifetimeChargesRealCents!);
        near(data["federalTaxDiffCents"] as string, federal, what);
        near(data["chargesDiffCents"] as string, charges, what);
        expect(federal, what).toBeLessThan(0);
        expect(federal + charges, what).toBeGreaterThan(0);
        break;
      }
      case "tax_from_pre_tax": {
        const { convertingYears, taxFromPreTaxYears } = result.candidates.find((x) => x.key === key)!.score!;
        expect([data["years"], data["convertingYears"]], what).toEqual([taxFromPreTaxYears, convertingYears]);
        expect(2 * taxFromPreTaxYears!, what).toBeGreaterThan(convertingYears!);
        break;
      }
      case "within_noise":
        // Success by McNemar's test; money by its error (99% between candidates, 95% on fresh paths) or a difference under 0.1% of what the naive plan leaves.
        if (result.objective === "success") expect(successDiffers(c), what).toBe(false);
        else expect(Math.abs(c.mean) <= (data["fresh"] === true ? Z : 2.5758293035489) * c.se || Math.abs(c.mean) < mean(amounts(a)) / 1000, what).toBe(true);
        break;
      default:
        expect.fail(`${what}: a reason this suite does not check`);
    }
  }
}

const ROTH: StudyQuestion = { kind: "roth_conversion", params: { objective: "after_tax_wealth" } };
const CLAIMING: StudyQuestion = { kind: "claiming", params: { objective: "success" } };

afterAll(async () => {
  await pool.close();
  if (process.env["GATE_OUT"]) writeFileSync(process.env["GATE_OUT"], JSON.stringify({ engineVersion: ENGINE_VERSION, ...figures }, null, 1));
});

describe.skipIf(!TEST_DATABASE_URL || !WHOLE_GATE)("Phase 5 gate, G1 and G1m: a couple with a large IRA", () => {
  let gate: Gate;
  let roth: Answer;
  let verdict: StudyVerdict;
  beforeAll(async () => {
    gate = await Gate.open(G1);
  }, 120_000);
  afterAll(() => gate?.close());

  it("Roth conversions: the same twice, and better than none or explained", async () => {
    roth = await gate.askTwice("G1 roth", gate.planId, ROTH);
    verdict = await checkComparison(gate, "G1 roth", roth);
  }, LONG);

  it("a third seed gives the same verdict", async () => {
    const other = await gate.askSeed12345("G1 roth", ROTH);
    expect(other.result.verdict).toBe(verdict);
  }, LONG);

  it("no level amount of 31 beats the study's choice by more than noise or 2% of the gain", async () => {
    const { input: naive } = await gate.inputOf(gate.planId);
    const amounts = (o: SimOutput) => afterTax(o, roth.result.heirTaxBp);
    const at = { paths: 2_000 };
    const base = await simulate(naive, at);
    const chosen = await simulate((await gate.save(roth, roth.result.winnerKey!)).input, at);
    const rows: { annual: number; gain: number; output: SimOutput }[] = [];
    for (let annual = 0; annual <= 300_000; annual += 10_000) {
      const output = annual === 0 ? base : await simulate({ ...naive, settings: { ...naive.settings, conversions: { kind: "level", annualCents: dollars(annual), window: {} } } }, at);
      rows.push({ annual, gain: compare(base, output, amounts).mean, output });
    }
    const best = rows.reduce((a, b) => (b.gain > a.gain ? b : a));
    const gain = compare(base, chosen, amounts).mean;
    const behind = compare(chosen, best.output, amounts);
    figures["G1 level amounts"] = { rows: rows.map(({ annual, gain: g }) => [annual, Math.round(g) / 100]), best: best.annual, winnerGain: gain / 100, bestGain: best.gain / 100, bestLessWinner: behind.mean / 100, se: behind.se / 100 };
    expect(behind.mean <= Z * behind.se || gain >= 0.98 * best.gain, `best ${best.annual}: ${best.gain}, chosen ${gain}`).toBe(true);
  }, LONG);

  // Not in the design's table: the prototype lost with other orders on this household.
  it("withdrawal order, beside the table: the same twice, and better than taxable first or explained", async () => {
    await checkComparison(gate, "G1 order", await gate.askTwice("G1 order", gate.planId, { kind: "withdrawal_order", params: {} }));
  }, LONG);

  it("G1m, with a marketplace quote: explained, with the capped choices scored and other figures than G1's", async () => {
    const quote = { benchmarkMonthlyCents: dollars(1_000), enrolledMonthlyCents: dollars(1_000), quotedAtAge: 62 };
    const doc = { ...gate.doc, spending: { ...gate.doc.spending, healthcare: { marketplace: { p1: quote, p2: quote } } } };
    const answer = await gate.askTwice("G1m roth", await gate.scenario({ doc }), ROTH);
    await checkComparison(gate, "G1m roth", answer);
    const capped = answer.result.candidates.filter((c) => c.label.type === "conversions" && c.label.rule.kind === "fill" && c.label.rule.underAcaLimit);
    expect(capped.length).toBeGreaterThanOrEqual(2);
    for (const c of capped) expect(c.status, c.key).toBe("scored");
    expect(roth.result.candidates.some((c) => c.key.includes("aca"))).toBe(false);
    const naive = (r: StudyResult) => r.candidates.find((c) => c.key === r.naiveKey)!.score!;
    // A premium is paid in the three years before Medicare.
    expect(BigInt(naive(answer.result).chargesMean)).toBeGreaterThan(BigInt(naive(roth.result).chargesMean));
    expect(answer.result.digest).not.toBe(roth.result.digest);
  }, LONG);
});

describe.skipIf(!TEST_DATABASE_URL)("Phase 5 gate, G2: one person with a Roth account and an IRA", () => {
  let gate: Gate;
  beforeAll(async () => {
    gate = await Gate.open(G2);
  }, 120_000);
  afterAll(() => gate?.close());

  it("withdrawal order: the same twice, and better than taxable first or explained", async () => {
    await checkComparison(gate, "G2 order", await gate.askTwice("G2 order", gate.planId, { kind: "withdrawal_order", params: {} }));
  }, LONG);
});

describe.skipIf(!TEST_DATABASE_URL || !WHOLE_GATE)("Phase 5 gate, G3: a couple whose money is tight", () => {
  let gate: Gate;
  let claiming: Answer;
  let verdict: StudyVerdict;
  beforeAll(async () => {
    gate = await Gate.open(G3);
  }, 120_000);
  afterAll(() => gate?.close());

  it("claiming ages: the same twice, and better than 62 and 62 or explained", async () => {
    claiming = await gate.askTwice("G3 claiming", gate.planId, CLAIMING);
    verdict = await checkComparison(gate, "G3 claiming", claiming);
  }, LONG);

  it("a third seed gives the same verdict", async () => {
    const other = await gate.askSeed12345("G3 claiming", CLAIMING);
    expect(other.result.verdict).toBe(verdict);
  }, LONG);

  // Every household of the table beats its naive plan, so none of them shows the gate's other half. A
  // plan that already has the ages the study chose must be told so, with the numbers.
  it("claiming ages asked again of the plan that has the answer: nothing beats it, and the result says why", async () => {
    const saved = await gate.save(claiming, claiming.result.winnerKey!);
    const again = await gate.ask(saved.scenarioId, CLAIMING);
    figures["G3 claiming, asked again"] = { seconds: again.seconds, result: again.result };
    expectPinned("G3 claiming, asked again", again.result);
    expect(await checkComparison(gate, "G3 claiming, asked again", again)).toBe("naive_best");
    expect(again.result.winnerKey).toBe(claiming.result.winnerKey);
    expect(again.result.reasons.map((x) => x.code)).toContain("already_best");
  }, LONG);

  it("Roth conversions: nothing is recommended that fails more often", async () => {
    await checkComparison(gate, "G3 roth", await gate.askTwice("G3 roth", gate.planId, ROTH));
  }, LONG);

  it("safe spending: the amount meets the target, 100 dollars more does not, and saving it gives the same run", async () => {
    const question: StudyQuestion = { kind: "safe_spending", params: { targetBp: 9000 } };
    const answer = await gate.askTwice("G3 safe spending", gate.planId, question);
    const found = answer.result.answer!;
    if (found.kind !== "safe_spending") throw new Error("wrong answer");
    expect(found).toMatchObject({ outcome: "found", needPaths: 9_000 });

    const { input } = await gate.inputOf(gate.planId);
    const at = (cents: bigint) => simulate({ ...input, spending: { ...input.spending, baseAnnualCents: String(cents), essentialAnnualCents: String((BigInt(input.spending.essentialAnnualCents) * cents) / BigInt(input.spending.baseAnnualCents)) } });
    const amount = BigInt(found.annualCents!);
    const [meets, more] = [await at(amount), await at(amount + 10_000n)];
    expect(meets.successPaths).toBeGreaterThanOrEqual(9_000);
    expect(more.successPaths).toBeLessThan(9_000);

    const run = await gate.run((await gate.save(answer, SAFE_SPENDING_KEY)).scenarioId);
    expect(run.successPaths).toBe(meets.successPaths);
    expect(run.summary!.endingAfterTaxReal).toEqual(meets.summary.endingAfterTaxReal);

    const other = await gate.askSeed12345("G3 safe spending", question);
    figures["G3 safe spending, recomputed"] = { at: meets.successPaths, more: more.successPaths };
    const again = other.result.answer!;
    if (again.kind !== "safe_spending") throw new Error("wrong answer");
    const inBand = BigInt(again.annualCents!) >= BigInt(found.band!.lowCents) && BigInt(again.annualCents!) <= BigInt(found.band!.highCents);
    expect(inBand, `${again.annualCents} in ${JSON.stringify(found.band)}`).toBe(true);
  }, LONG);

  it("earliest retirement, with both still at work: the age meets the target, the two before it do not, and each age is a hand-edited profile", async () => {
    // Everybody in G3 has retired, so the question needs its working twin: the same money and
    // benefits, two salaries and 16,000 dollars saved a year, retiring together in January 2030.
    const people = { p1: { ...gate.doc.people.p1, retirementAge: 65 }, p2: { ...gate.doc.people.p2!, retirementAge: 63 } };
    const saves = (n: number) => ({ employee: { mode: "annual" as const, annualCents: dollars(n) }, employer: { mode: "none" as const } });
    const doc: RetirementProfileDocInput = {
      ...gate.doc,
      people,
      incomes: { pay1: { kind: "salary", personId: "p1", annualGrossCents: dollars(90_000) }, pay2: { kind: "salary", personId: "p2", annualGrossCents: dollars(50_000) } },
      contributions: { [id(31)]: saves(8_000), [id(33)]: saves(8_000) },
    };
    const working = await gate.scenario({ doc });
    const answer = await gate.askTwice("G3w earliest retirement", working, { kind: "earliest_retirement", params: { who: "together", targetBp: 9000 } });
    const found = answer.result.answer!;
    if (found.kind !== "earliest_retirement") throw new Error("wrong answer");
    const resolve = createStudyResolver(answer.input.source, realPlannerEnv());
    const scored = found.options.filter((o) => o.status === "scored");
    const counts = new Map<string, number>();
    for (const option of scored) {
      const [p1, p2] = option.ages;
      const typed = option.now
        ? { p1: { ...people.p1, retirementMonth: "2027-01" }, p2: { ...people.p2, retirementMonth: "2027-01" } }
        : { p1: { ...people.p1, retirementAge: p1!.age }, p2: { ...people.p2, retirementAge: p2!.age } };
      const { input, hash } = await gate.inputOf(await gate.scenario({ doc: { ...doc, people: typed } }));
      const asStudied = resolve(retirementPatch(option, answer.input.source.doc.people, answer.input.base.plan.startMonth)).input!;
      expect(await inputHash(asStudied), option.key).toBe(hash);
      const { successPaths } = await simulate(input);
      expect(successPaths, option.key).toBe(option.successPaths);
      counts.set(option.key, successPaths);
    }
    figures["G3w ages, recomputed"] = Object.fromEntries(counts);
    if (found.outcome === "none") {
      // Nobody reaches the target by the last age: every age tried misses it.
      for (const [key, n] of counts) expect(n, key).toBeLessThan(9_000);
      return;
    }
    const index = scored.findIndex((o) => o.key === found.answerKey);
    expect(counts.get(found.answerKey!)).toBeGreaterThanOrEqual(9_000);
    const before = scored.slice(Math.max(0, index - 2), index);
    if (found.outcome === "age") expect(before.length).toBeGreaterThan(0);
    for (const o of before) expect(counts.get(o.key), o.key).toBeLessThan(9_000);
    const run = await gate.run((await gate.save(answer, found.answerKey!)).scenarioId);
    expect(run.successPaths).toBe(counts.get(found.answerKey!));
  }, LONG);
});

describe.skipIf(!TEST_DATABASE_URL)("Phase 5 gate, G4: a modest plan whose heirs pay 12%", () => {
  let gate: Gate;
  beforeAll(async () => {
    gate = await Gate.open(G4, { wealth: { heirTaxBp: 1200 } });
  }, 120_000);
  afterAll(() => gate?.close());

  // The design expected fills to lose here, as the 12% fill of the prototype did. It does lose, and so
  // does everything above it; half the 10% bracket, which the prototype did not try, wins.
  it("Roth conversions: the same twice, and better than none or explained; filling the 12% bracket or more is ruled out", async () => {
    const answer = await gate.askTwice("G4 roth", gate.planId, ROTH);
    await checkComparison(gate, "G4 roth", answer);
    for (const key of ["fill:b1", "fill:b2", "fill:b3"]) expect(answer.result.candidates.find((c) => c.key === key), key).toMatchObject({ eligible: false, vsNaive: { successDistinct: true } });
  }, LONG);
});
