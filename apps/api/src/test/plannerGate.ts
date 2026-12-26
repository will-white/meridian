import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import type { z } from "zod";
import { account, balanceSnapshot, planStudy, type Db } from "@meridian/db";
import { DATA_VERSION, ENGINE_VERSION } from "@meridian/retirement";
import { createSimPool, DEV_THREAD_ENTRY, type SimOutput } from "@meridian/retirement/node";
import { canonicalJson, defaultRunSettings, ProfileResponse, RETIREMENT_API_PREFIX, RunRequestResponse, ScenarioInputResponse, ScenarioView, SimInput, SimRunDetail, StudyDetail, StudyInput, StudyRequestResponse, type PairedDifference, type RetirementProfileDocInput, type RunSettingsInput, type StudyQuestion, type StudyResult, type StudyVerdict } from "@meridian/shared";
import { createTestApp, signInOwner, TEST_DATABASE_URL, type TestApp } from "./helpers.js";

/**
 * What the planner's gates share (plannerV2Gate.test.ts, combinedGate.test.ts): the named households
 * of docs/design/phase-5/optimizers.md §13 typed in as an owner would, the app around them, and the
 * figures of a study worked out again from plain simulations, with the statistics written out here.
 */

export const R = RETIREMENT_API_PREFIX;
/** The plan starts in January 2027. */
export const NOW = new Date("2027-01-04T18:00:00Z");
/** The last trading day before it: an investment account's later balance would not count yet. */
export const BALANCES = "2026-12-31";
export const THREADS = 3;
export const FULL = 10_000;
export const LONG = 1_800_000;
export const INLINE_WORKER = fileURLToPath(new URL("./drainInline.ts", import.meta.url));
/** Two-sided 95%, typed here on purpose: the shared constant is one of the things under test. */
export const Z = 1.959963984540054;
/** One-sided 1 in 400: what a gain must stand out by when the choice before it failed its check. */
export const Z_AGAIN = 2.807033768343811;

// ---- The households ----

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const dollars = (n: number) => String(n * 100);

export interface GateAccount {
  id: string;
  name: string;
  type: "ira" | "roth" | "brokerage" | "savings";
  dollars: number;
  owner?: "p1" | "p2";
  basis?: number;
}
export interface Household {
  accounts: GateAccount[];
  doc: Omit<RetirementProfileDocInput, "accounts" | "schemaVersion" | "state" | "allocation">;
}

export const TREATMENT = { ira: "pre_tax", roth: "roth", brokerage: "taxable", savings: "none" } as const;
/** 60% stocks, 40% bonds, in every invested account. */
export const SIXTY_FORTY = { us_stock: 6000, intl_stock: 0, bonds: 4000, cash: 0, real_estate: 0, other: 0 };

export const retired = (name: string, birthYear: number, longevity: RetirementProfileDocInput["people"]["p1"]["longevity"]) => ({
  name,
  birthYear,
  birthMonth: 1,
  retirementAge: 2027 - birthYear,
  longevity,
});
export const benefit = (monthly: number, years: number) => ({ mode: "estimate" as const, monthlyAtFraCents: dollars(monthly), asOfYear: 2027, claimAge: { years, months: 0 } });
export const spending = (base: number, essential = base) => ({
  base: { mode: "manual" as const, annualCents: dollars(base) },
  essential: { mode: "manual" as const, annualCents: dollars(essential) },
  healthcare: {},
  longTermCare: {},
});

/** "Large IRA": a couple of 62 with two million before tax and years of low income ahead. */
export const G1: Household = {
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
export const G2: Household = {
  accounts: [
    { id: id(21), name: "IRA", type: "ira", dollars: 1_200_000 },
    { id: id(22), name: "Roth", type: "roth", dollars: 600_000, basis: 600_000 },
    { id: id(23), name: "Brokerage", type: "brokerage", dollars: 100_000, basis: 100_000 },
    { id: id(24), name: "Savings", type: "savings", dollars: 20_000 },
  ],
  doc: { people: { p1: retired("One", 1965, { mode: "fixed", age: 92 }) }, socialSecurity: { p1: benefit(3_000, 67) }, spending: spending(80_000) },
};

/** "Tight couple": claims at 62 and 62, lives as long as the table says. */
export const G3: Household = {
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
export const G4: Household = {
  accounts: [
    { id: id(41), name: "IRA", type: "ira", dollars: 250_000 },
    { id: id(42), name: "Roth", type: "roth", dollars: 10_000, basis: 10_000 },
    { id: id(43), name: "Brokerage", type: "brokerage", dollars: 150_000, basis: 150_000 },
    { id: id(44), name: "Savings", type: "savings", dollars: 20_000 },
  ],
  doc: { people: { p1: retired("One", 1965, { mode: "fixed", age: 92 }) }, socialSecurity: { p1: benefit(2_500, 67) }, spending: spending(45_000) },
};

/**
 * "At work": a couple of 42 and 40 with fifteen years to save and grow. Their plan funds nearly every future, so a
 * few lost ones refuse a rule, and the rules that gain most all lose the same few (docs/improvements.md, "Fix round").
 */
export const G5: Household = {
  accounts: [
    { id: id(51), name: "IRA", type: "ira", dollars: 800_000, owner: "p1" },
    { id: id(52), name: "Roth", type: "roth", dollars: 60_000, owner: "p1", basis: 60_000 },
    { id: id(53), name: "Brokerage", type: "brokerage", dollars: 200_000, basis: 200_000 },
    { id: id(54), name: "Savings", type: "savings", dollars: 30_000 },
  ],
  doc: {
    people: { p1: { ...retired("One", 1985, { mode: "fixed", age: 92 }), retirementAge: 58 }, p2: { ...retired("Two", 1987, { mode: "fixed", age: 92 }), retirementAge: 60 } },
    incomes: { pay: { kind: "salary", personId: "p1", annualGrossCents: dollars(140_000) } },
    socialSecurity: { p1: benefit(3_000, 67), p2: benefit(1_500, 67) },
    spending: spending(80_000, 50_000),
  },
};

/**
 * "Next in line": one person of 44 whose plan funds nearly every future. The rule that gains most passes the search with
 * two futures won and four lost and fails its check, none won and ten lost (docs/improvements.md, "Final check").
 */
export const G6: Household = {
  accounts: [
    { id: id(61), name: "IRA", type: "ira", dollars: 400_000 },
    { id: id(62), name: "Roth", type: "roth", dollars: 50_000, basis: 50_000 },
    { id: id(63), name: "Brokerage", type: "brokerage", dollars: 150_000, basis: 150_000 },
    { id: id(64), name: "Savings", type: "savings", dollars: 30_000 },
  ],
  doc: {
    people: { p1: { ...retired("One", 1982, { mode: "fixed", age: 95 }), retirementAge: 60 } },
    incomes: { pay: { kind: "salary", personId: "p1", annualGrossCents: dollars(110_000) } },
    socialSecurity: { p1: benefit(2_800, 67) },
    spending: spending(50_000, 35_000),
  },
};

/**
 * "Further down": a couple of 42 and 39 whose plan funds nearly every future. With the study's seed 778 the combination
 * that gains most fails its check, and so do the next eight on the full count: large conversions that lose the same few
 * futures. A smaller one holds (docs/improvements.md, "Combined retirement study", 3).
 */
export const G7: Household = {
  accounts: [
    { id: id(71), name: "IRA", type: "ira", dollars: 505_000, owner: "p1" },
    { id: id(72), name: "Roth", type: "roth", dollars: 31_000, owner: "p1", basis: 31_000 },
    { id: id(73), name: "Brokerage", type: "brokerage", dollars: 169_000, basis: 169_000 },
    { id: id(74), name: "Savings", type: "savings", dollars: 39_000 },
  ],
  doc: {
    people: { p1: { ...retired("One", 1985, { mode: "fixed", age: 92 }), retirementAge: 61 }, p2: { ...retired("Two", 1988, { mode: "fixed", age: 92 }), retirementAge: 62 } },
    incomes: { pay: { kind: "salary", personId: "p1", annualGrossCents: dollars(118_000) } },
    socialSecurity: { p1: benefit(2_900, 67), p2: benefit(1_500, 67) },
    spending: spending(63_000, 44_000),
  },
};
export const G7_SETTINGS: Partial<RunSettingsInput> = { seed: 778, wealth: { heirTaxBp: 2200 } };

export function profileDoc({ accounts, doc }: Household): RetirementProfileDocInput {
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

export const settings = (o: Partial<RunSettingsInput> = {}): RunSettingsInput => ({ ...defaultRunSettings(), paths: FULL, seed: 1, ...o });

// ---- The household's app: the API, the worker's runner, and what a study says ----

export interface WorkerRunner {
  drainQueue(ctx: { db: Db; config: Record<string, unknown>; client: Record<string, never>; now: () => Date; log: Record<"info" | "warn" | "error", (m: string) => void> }): Promise<number>;
}

export function parsed<T extends z.ZodTypeAny>(schema: T, res: LightMyRequestResponse, status = 200): z.infer<T> {
  expect(res.statusCode, res.body.slice(0, 400)).toBe(status);
  const result = schema.safeParse(res.json());
  expect(result.success, `${res.body.slice(0, 400)} ${JSON.stringify(result.error?.issues ?? [])}`).toBe(true);
  return result.data as z.infer<T>;
}

/** The figures of docs/phase-5-gate.md. */
export const figures: Record<string, unknown> = {};

/**
 * What each study answered under this engine and these data: the digest over every scored path, and
 * the choice. They hold a study to its answer across machines and days, where running it twice holds
 * it only to itself. A new ENGINE_VERSION or DATA_VERSION may move them: then read the new figures,
 * say in docs/phase-5-gate.md what moved and why, and write them here. Under the same versions a
 * changed digest is a defect, or a search changed on purpose: the Roth answers moved, each to a larger
 * gain, when that study's search went deeper (docs/phase-5-gate.md, "The deeper Roth search"), and again,
 * with the combined ones, when the steps reached one bracket higher (docs/improvements.md, "Fix round").
 */
export const PINNED_UNDER = { engine: "2.0.2", data: "2026.12.0" };
export const PINNED: Record<string, [digest: string, choice: string]> = {
  "G1 roth": ["7256dbe2", "fill:b4:t1:s5000:to83"],
  "G1 roth, seed 12345": ["b32a44b4", "fill:b4:t1:s5000:to82"],
  "G1 order": ["ece9f8f3", "order:proportional"],
  "G1m roth": ["54f443e0", "fill:t0:aca:to79"],
  "G2 order": ["e85469f8", "order:bracket_fill:1"],
  "G3 claiming": ["d2dff9a5", "claim:p1-69-0:p2-62-0"],
  "G3 claiming, seed 12345": ["8bf9d464", "claim:p1-70-0:p2-62-0"],
  "G3 claiming, asked again": ["beffe2d9", "claim:p1-69-0:p2-62-0"],
  "G3 roth": ["6e48f28c", "fill:b1:s6000:to69"],
  "G3 safe spending": ["972dab35", "7710000"],
  "G3 safe spending, seed 12345": ["eb02a215", "7710000"],
  "G3w earliest retirement": ["d0637f67", "p1-63:p2-61"],
  "G4 roth": ["5d74eff9", "fill:b0:s8500:to66"],
  "G5 roth": ["63ec6f57", "fill:b1:s7500:to89"],
  "G6 roth": ["fab861b2", "fill:b1:s7500:to77"],
  "G1 combined": ["48cf1215", "claim:p1-69-0:p2-69-0|order:default|fill:b4:t1:s5000:to82"],
  "G1m combined": ["8d297abb", "claim:p1-69-0:p2-69-0|order:default|fill:t0:aca:to78"],
  "G2 combined": ["1fe6a322", "claim:p1-69-0|order:bracket_fill:0|fill:b3:t0:to68"],
  "G2 combined, seed 12345": ["862248ee", "claim:p1-69-0|order:bracket_fill:0|fill:b3:t0:to68"],
  "G3 combined": ["be5488a1", "claim:p1-68-0:p2-62-0|order:bracket_fill:0|fill:b1:s5000:to66"],
  "G4 combined": ["44298fd8", "claim:p1-66-0|order:default|fill:b0:s7500:to67"],
  "G5 combined": ["4a5f5e7c", "claim:p1-69-0:p2-66-0|order:default|fill:b1:s7500:to89"],
  "G6 combined": ["a5fc3e1c", "claim:p1-69-0|order:default|fill:b2:s6000:to82"],
  "G7 combined": ["e487f6e7", "claim:p1-70-0:p2-68-0|order:default|fill:b0:to80"],
};
export function expectPinned(name: string, r: StudyResult): void {
  const choice = r.answer === undefined ? r.winnerKey : r.answer.kind === "safe_spending" ? r.answer.annualCents : r.answer.kind === "earliest_retirement" ? (r.answer.answerKey ?? "none") : "";
  expect({ engine: ENGINE_VERSION, data: DATA_VERSION }, "the pinned answers belong to these versions").toEqual(PINNED_UNDER);
  expect([r.digest, choice], name).toEqual(PINNED[name]);
}

export interface Answer {
  studyId: string;
  scenarioId: string;
  result: StudyResult;
  input: StudyInput;
  seconds: number;
}

export class Gate {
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
    const runner = (await import(/* @vite-ignore */ new URL("../../../worker/src/runner.ts", import.meta.url).pathname)) as WorkerRunner;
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
    const typed = household.doc.people;
    expect(input.household.people.map((p) => p.retirementMonth)).toEqual([typed.p1, typed.p2].flatMap((p) => (p == null ? [] : [`${p.birthYear + p.retirementAge!}-01`])));
    expect(input.settings).toMatchObject({ seed: o.seed ?? 1, paths: FULL, returnModel: { kind: "bootstrap", meanBlockYears: 10 }, charges: { irmaa: true, aca: "current_law", stateTax: true }, conversions: { kind: "schedule" }, withdrawalOrder: { kind: "default" } });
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

  /** The question asked once, on threads, against its pinned answer. */
  async askPinned(name: string, scenarioId: string, question: StudyQuestion): Promise<Answer> {
    const answer = await this.ask(scenarioId, question);
    figures[name] = { seconds: answer.seconds, result: answer.result };
    expectPinned(name, answer.result);
    return answer;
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

export const pool = createSimPool({ threads: THREADS, threadEntry: DEV_THREAD_ENTRY });
export const simulate = (input: SimInput, o: { seed?: number; paths?: number } = {}): Promise<SimOutput> =>
  pool.run({ ...input, settings: { ...input.settings, seed: o.seed ?? input.settings.seed, paths: o.paths ?? FULL } }, { maxRunMs: LONG });

export const funded = (o: SimOutput): boolean[] => Array.from(o.depletionYear, (year) => year === -1);
/** What each future leaves after the heirs' tax, in cents. */
export const afterTax = (o: SimOutput, heirTaxBp: number): number[] => Array.from(o.endingRealCents, (all, k) => Number(all) - (Number(o.endingDeferredRealCents![k]) * heirTaxBp) / 10_000);
/** That, plus everything spent. */
export const income = (o: SimOutput, heirTaxBp: number): number[] => afterTax(o, heirTaxBp).map((v, k) => v + Number(o.lifetimeSpendingRealCents[k]));
export const mean = (v: readonly number[]) => v.reduce((s, x) => s + x, 0) / v.length;
export const meanCents = (v: ArrayLike<bigint>) => mean(Array.from(v, Number));

export interface Compared {
  won: number;
  lost: number;
  mean: number;
  se: number;
  median: number;
}

/** B against A: optimizers.md §2.2 written out (the text's formulas, not `paired.ts`). */
export function compare(a: SimOutput, b: SimOutput, amounts: (o: SimOutput) => number[]): Compared {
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
export const successDiffers = ({ won, lost }: { won: number; lost: number }, z = Z): boolean => Math.max(Math.abs(won - lost) - 1, 0) ** 2 > z * z * (won + lost);
export const failsMore = (c: { won: number; lost: number }): boolean => successDiffers(c) && c.lost > c.won;

/** §2.4's table; the gain of a choice checked after another failed stands out by `z` = `Z_AGAIN` errors. */
export function verdictFrom(c: Compared, byShare: boolean, z = Z): StudyVerdict {
  if (byShare) return successDiffers(c, z) && c.won > c.lost ? "beats_naive" : "not_confirmed";
  if (!(c.mean > z * c.se) || failsMore(c)) return "not_confirmed";
  return c.median > 0 ? "beats_naive" : "mixed";
}

/** The stored cents of a path are rounded, the study's dollars are not: a mean or a median may differ by a cent or two. */
export const near = (cents: string | undefined, value: number, what: string) => expect(Math.abs(Number(cents) - value), `${what}: ${cents} against ${value}`).toBeLessThanOrEqual(2);

export function expectPair(pair: Pick<PairedDifference, "won" | "lost" | "meanDiff" | "medianDiff" | "seCents">, c: Compared, what: string): void {
  expect([pair.won, pair.lost], what).toEqual([c.won, c.lost]);
  near(pair.meanDiff, c.mean, `${what}, mean`);
  near(pair.seCents, c.se, `${what}, standard error`);
  near(pair.medianDiff, c.median, `${what}, median`);
}

export const freshOf = (seed: number) => (seed >= 2 ** 31 ? seed - 2 ** 31 : seed + 2 ** 31);
/** The seeds of a study's checks in their order: the first choice's and those of two more. For seeds under 2^28, as the gates' are. */
export const checksOf = (seed: number) => [0, 1, 2].map((n) => freshOf(seed) + n * 2 ** 28);

/**
 * Gate items 2, 3 and 6 for a comparison: the winner, saved as a scenario, is run on its own and
 * gives the study's figures; the fresh paths, simulated again, give the verdict; the winner does not
 * fail distinguishably more often; a study without `beats_naive` explains itself; and each choice that
 * did not hold, simulated again on the fresh paths of its own check, does not.
 */
export async function checkComparison(gate: Gate, name: string, answer: Answer): Promise<StudyVerdict> {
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

  // The checks ran in order; the first that held decides, and when none did the first of them.
  const checks = checksOf(seed);
  const failed = confirm.failed ?? [];
  const held = result.verdict !== "not_confirmed";
  const at = checks.indexOf(confirm.seed);
  expect(at, name).toBe(held ? failed.length : 0);
  expect(failed.map((f) => f.seed), name).toEqual(checks.slice(held ? 0 : 1).slice(0, failed.length));
  expect(new Set([winner.key, ...failed.map((f) => f.key)]).size, name).toBe(failed.length + 1);
  for (const f of failed) {
    const again = compare(await simulate(naiveInput, { seed: f.seed }), await simulate((await gate.save(answer, f.key)).input, { seed: f.seed }), amounts);
    expectPair(f.pair, again, `${name}, ${f.key}`);
    expect(verdictFrom(again, byShare, f.seed === checks[0] ? Z : Z_AGAIN), `${name}, ${f.key}`).not.toBe("beats_naive");
  }

  const fresh = { naive: await simulate(naiveInput, { seed: confirm.seed }), winner: await simulate(saved.input, { seed: confirm.seed }) };
  expect(confirm.paths).toBe(FULL);
  expect([confirm.naive.successPaths, confirm.winner.successPaths]).toEqual([fresh.naive.successPaths, fresh.winner.successPaths]);
  const decisive = compare(fresh.naive, fresh.winner, amounts);
  expectPair(confirm.pair, decisive, `${name}, fresh paths`);
  const verdict = winner.key === result.naiveKey ? "naive_best" : verdictFrom(decisive, byShare, at === 0 ? Z : Z_AGAIN);
  expect(result.verdict).toBe(verdict);
  expect(failsMore(decisive), `${name}: the recommended plan fails more often`).toBe(false);

  if (verdict !== "beats_naive") {
    expect(result.reasons.filter((r) => r.code !== "already_best").length, `${name} explains itself`).toBeGreaterThan(0);
  }
  await checkReasons(gate, name, answer, naiveInput, fresh, amounts);
  return verdict;
}

/** The numbers of every reason, from plain simulations of the plan it names and of the naive one. */
export async function checkReasons(gate: Gate, name: string, answer: Answer, naiveInput: SimInput, fresh: { naive: SimOutput; winner: SimOutput }, amounts: (o: SimOutput) => number[]): Promise<void> {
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
    if (code === "check_failed") {
      // The pair was worked out again from its own paths before; the reason repeats it.
      const { seed, pair } = result.confirm!.failed!.find((f) => f.key === key)!;
      const { won, lost, meanDiff, seCents, medianDiff } = pair;
      const byShare = result.objective === "success";
      // A clear gain that the middle future has no part in: the first check of a study ends there, so this is a later one.
      const carried = !byShare && !failsMore(pair) && Number(meanDiff) > Z_AGAIN * Number(seCents) && Number(medianDiff) <= 0;
      expect(data, what).toEqual({ key, seed, won, lost, meanDiffCents: meanDiff, seCents, moreFail: !byShare && failsMore(pair), ...(carried ? { medianDiffCents: medianDiff } : {}) });
      continue;
    }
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

export const ROTH: StudyQuestion = { kind: "roth_conversion", params: { objective: "after_tax_wealth" } };
export const CLAIMING: StudyQuestion = { kind: "claiming", params: { objective: "success" } };

/** At the end of a suite: its threads, and its figures when a file is named. */
export async function closeGate(out?: string): Promise<void> {
  await pool.close();
  if (out) writeFileSync(out, JSON.stringify({ engineVersion: ENGINE_VERSION, ...figures }, null, 1));
}
