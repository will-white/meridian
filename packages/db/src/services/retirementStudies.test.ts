import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  chosenChange,
  createStudyResolver,
  defaultRunSettings,
  effectiveProfileDoc,
  inputHash,
  RetirementProfileDoc,
  StudyDetail,
  StudyInput,
  StudyKind,
  StudyRequestResponse,
  StudyView,
  type StudyQuestion,
} from "@meridian/shared";
import { auditLog, balanceSnapshot, job, planStudy, scenario, simRun } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { drainFakeRuns, FAKE_ENGINE_VERSION, FAKE_STUDY_CHOICE, fakePlannerEnv, fakeStudyResult, finishFakeStudy } from "../test/retirementFakes.js";
import { RETIREMENT_SEED_NOW, RETIREMENT_SEED_TODAY, retirementFixtureDoc, seedRetirementFixture, type RetirementSeed } from "../test/retirementSeed.js";
import type { AuditContext } from "./audit.js";
import { claimNextJob } from "./jobs.js";
import { compareScenarios, requestComparisonRuns } from "./retirementCompare.js";
import { putProfile } from "./retirementProfile.js";
import { requestRun, requeueStalledSimJobs } from "./retirementRuns.js";
import { createScenario, updateScenario } from "./retirementScenarios.js";
import { freezeScenario, loadScenario, requireProfile } from "./retirementStore.js";
import {
  applyStudy,
  beginStudy,
  cancelStudy,
  completeStudy,
  deleteStudy,
  failOrphanedStudies,
  failStudy,
  getStudy,
  KEEP_FAILED_STUDIES,
  KEEP_STUDIES,
  listStudies,
  releaseStudy,
  reportStudyProgress,
  requestStudy,
  requestStudyCancel,
} from "./retirementStudies.js";

/** The study lifecycle (optimizers.md §6 to §8) with fake results: no engine runs here. */

const q = { today: RETIREMENT_SEED_TODAY, now: RETIREMENT_SEED_NOW, env: fakePlannerEnv() };
let batch = 0;
const ctx = (): AuditContext => ({ userId: null, batchId: `00000000-0000-4000-8000-${String(++batch).padStart(12, "0")}` });
const QUESTIONS: Record<StudyKind, StudyQuestion> = {
  withdrawal_order: { kind: "withdrawal_order", params: {} },
  roth_conversion: { kind: "roth_conversion", params: { objective: "after_tax_wealth" } },
  claiming: { kind: "claiming", params: { objective: "success" } },
  safe_spending: { kind: "safe_spending", params: { targetBp: 9000 } },
  earliest_retirement: { kind: "earliest_retirement", params: { who: "p1", targetBp: 9000 } },
  sensitivity: { kind: "sensitivity", params: {} },
  combined: { kind: "combined", params: { objective: "after_tax_wealth" } },
};
const CLAIMING = QUESTIONS.claiming;

describe.skipIf(!TEST_DATABASE_URL)("studies (optimizers.md §6 to §8)", () => {
  let t: TestDb;
  let seed: RetirementSeed;
  let base: string;
  let doc: RetirementProfileDoc;

  beforeAll(async () => {
    t = await createTestDb();
    seed = await seedRetirementFixture(t.db);
    doc = RetirementProfileDoc.parse(retirementFixtureDoc(seed));
    base = (await putProfile(t.db, { ...q, doc, expectedRevision: 0 }, ctx())).defaultScenarioId!;
  });
  // Every case starts without studies and jobs.
  afterEach(async () => {
    await t.db.delete(planStudy);
    await t.db.delete(simRun);
    await t.db.delete(job);
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  const ask = (question: StudyQuestion, o: { scenarioId?: string; force?: boolean; refresh?: boolean; env?: typeof q.env } = {}) =>
    requestStudy(t.db, { ...q, scenarioId: base, refresh: false, ...o, question }, ctx());
  const rowOf = async (id: string) => (await t.db.select().from(planStudy).where(eq(planStudy.id, id)))[0]!;
  const finished = async (question: StudyQuestion, o: Parameters<typeof ask>[1] = {}) => {
    const { study } = await ask(question, { force: true, ...o });
    expect(await finishFakeStudy(t.db, study.id, fakeStudyResult(question.kind))).toBe(true);
    return study.id;
  };

  it("a request freezes the question, the plan and its source, and queues one job of two attempts", async () => {
    const r = await ask(CLAIMING);
    expect(StudyRequestResponse.parse(r)).toEqual(r);
    expect(r).toMatchObject({ created: true, reused: false, baselineChanges: [] });
    expect(r.study).toMatchObject({ scenarioId: base, question: CLAIMING, status: "queued", stage: null, verdict: null, winner: null, answer: null, progressBp: 0, current: true, stalled: false });
    const row = await rowOf(r.study.id);
    const input = StudyInput.parse(row.input);
    expect(input).toEqual(row.input);
    expect(input.source).toMatchObject({ overrides: {}, today: q.today, settings: input.base.settings, meta: { scenarioId: base, scenarioRevision: 1, profileRevision: 1 } });
    expect(row).toMatchObject({ kind: "claiming", seed: input.base.settings.seed, dataVersion: q.env.dataVersion, engineVersion: null, profileRevision: 1, scenarioRevision: 1, baselineAsOf: input.base.meta.asOf });
    const jobs = await t.db.select().from(job);
    expect(jobs).toMatchObject([{ id: row.jobId, type: "retirement.study", status: "queued", maxAttempts: 2, payload: { studyId: row.id } }]);
  });

  it("one study at a time for the household: the same question answers with it, any other is refused", async () => {
    const { study } = await ask(CLAIMING);
    expect(await ask(CLAIMING)).toMatchObject({ created: false, reused: true, study: { id: study.id, current: true } });
    await expect(ask(QUESTIONS.sensitivity)).rejects.toMatchObject({ status: 409, code: "study_in_progress" });
    const other = await createScenario(t.db, { name: "Busy", settings: { ...defaultRunSettings(), seed: 9 } }, q, ctx());
    await expect(ask(CLAIMING, { scenarioId: other.id })).rejects.toMatchObject({ status: 409, code: "study_in_progress" });
    // The index is the last word if two requests race past the check.
    const { id: _id, jobId: _job, ...copy } = await rowOf(study.id);
    await expect(t.db.insert(planStudy).values(copy)).rejects.toThrow();
    await t.db.delete(scenario).where(eq(scenario.id, other.id));
  });

  it("a study being cancelled does not stand in the way", async () => {
    const { study } = await ask(CLAIMING);
    await beginStudy(t.db, study.id, { engineVersion: FAKE_ENGINE_VERSION });
    expect(await requestStudyCancel(t.db, study.id, q)).toMatchObject({ status: "running", cancelRequested: true });
    const next = await ask(CLAIMING);
    expect(next).toMatchObject({ created: true });
    expect((await rowOf(study.id)).status).toBe("cancelled");
    expect(await reportStudyProgress(t.db, study.id, { donePaths: 1, totalPaths: 2, stage: "screen" })).toBe(true);
    expect(await completeStudy(t.db, study.id, fakeStudyResult("claiming"), { paths: 2, elapsedMs: 1 })).toBe(false);
  });

  it("a finished answer is reused for the same question and engine, unless forced", async () => {
    const id = await finished(CLAIMING);
    expect(await ask(CLAIMING)).toMatchObject({ created: false, reused: true, study: { id, status: "done", current: true } });
    const newer = await ask(CLAIMING, { env: { ...q.env, engineVersion: "fake-2.0.0" } });
    expect(newer.created).toBe(true);
    await cancelStudy(t.db, newer.study.id);
    expect((await ask(CLAIMING, { force: true })).created).toBe(true);
  });

  it("the balances' new date alone leaves a study current; an edited plan, a moved balance or a new engine does not", async () => {
    const id = await finished(CLAIMING);
    const current = async (o: Partial<typeof q> = {}) => (await getStudy(t.db, id, { ...q, ...o })).current;
    expect(await current()).toBe(true);
    expect(await current({ env: { ...q.env, engineVersion: "fake-2.0.0" } })).toBe(false);
    // A refresh the next day: the same balances under another date.
    const tomorrow = { today: "2026-10-15", now: new Date(q.now.getTime() + 86_400_000) };
    const next = await requestStudy(t.db, { ...q, ...tomorrow, scenarioId: base, question: CLAIMING }, ctx());
    expect(next).toMatchObject({ created: false, reused: true, study: { id } });
    // One more dollar in Savings, refreshed: another plan.
    await t.db.update(balanceSnapshot).set({ balanceCents: 2000100n }).where(eq(balanceSnapshot.accountId, seed.accounts.S));
    const moved = await requestStudy(t.db, { ...q, ...tomorrow, scenarioId: base, question: CLAIMING }, ctx());
    expect(moved.created).toBe(true);
    expect(await current(tomorrow)).toBe(false);
    await cancelStudy(t.db, moved.study.id);
    await t.db.update(balanceSnapshot).set({ balanceCents: 2000000n }).where(eq(balanceSnapshot.accountId, seed.accounts.S));
    await requestStudy(t.db, { ...q, scenarioId: base, question: CLAIMING }, ctx());
    expect(await current()).toBe(true);
  });

  it("a plan that cannot run is refused and nothing is queued", async () => {
    const bad = await createScenario(t.db, { name: "Refused", settings: { ...defaultRunSettings(), seed: 4294967295 } }, q, ctx());
    await expect(ask(CLAIMING, { scenarioId: bad.id })).rejects.toMatchObject({ status: 409, code: "plan_incomplete" });
    expect(await t.db.select().from(job)).toEqual([]);
    await t.db.delete(scenario).where(eq(scenario.id, bad.id));
  });

  it("the job's side: claim, heartbeat, done; the list reads the answer without the result", async () => {
    const { study } = await ask(CLAIMING);
    expect(await beginStudy(t.db, study.id, { engineVersion: FAKE_ENGINE_VERSION })).toMatchObject({ skipped: false, dataVersion: q.env.dataVersion });
    expect(await reportStudyProgress(t.db, study.id, { donePaths: 500, totalPaths: 2000, stage: "screen" })).toBe(false);
    expect(await getStudy(t.db, study.id, q)).toMatchObject({ status: "running", stage: "screen", pathsDone: 500, pathsTotal: 2000, progressBp: 2500, result: null });
    const result = fakeStudyResult("claiming");
    expect(await completeStudy(t.db, study.id, result, { paths: 2100, elapsedMs: 1234.4 })).toBe(true);
    const detail = await getStudy(t.db, study.id, q);
    expect(StudyDetail.parse(detail)).toEqual(detail);
    expect(detail).toMatchObject({ status: "done", progressBp: 10000, pathsTotal: 2100, durationMs: 1234, engineVersion: FAKE_ENGINE_VERSION, verdict: "beats_naive", answer: null, result });
    expect(detail.winner).toEqual({ type: "claiming", ages: [{ personId: "p1", years: 70, months: 0 }] });
    const { items } = await listStudies(t.db, q);
    expect(items.map((i) => StudyView.strict().parse(i))).toEqual(items);
    expect(items).toHaveLength(1);
    await t.db.delete(job); // this case finished the study without its job
    const solved = await finished(QUESTIONS.safe_spending);
    expect((await listStudies(t.db, { ...q, kind: "safe_spending" })).items).toMatchObject([{ id: solved, verdict: null, winner: null, answer: { outcome: "found", annualCents: "8430000" } }]);
    expect((await listStudies(t.db, q)).items.map((i) => i.id)).toEqual([solved, study.id]);
    expect((await listStudies(t.db, { ...q, limit: 1 })).items).toHaveLength(1);
  });

  it("a result that does not parse, is too large or answers another kind is not stored", async () => {
    const { study } = await ask(CLAIMING);
    await beginStudy(t.db, study.id, { engineVersion: FAKE_ENGINE_VERSION });
    const done = (r: object) => completeStudy(t.db, study.id, r as never, { paths: 1, elapsedMs: 1 });
    await expect(done({ ...fakeStudyResult("claiming"), heirTaxBp: 0.5 })).rejects.toMatchObject({ code: "result_invalid" });
    await expect(done({ ...fakeStudyResult("claiming"), reasons: Array.from({ length: 8000 }, () => ({ code: "within_noise", data: { key: "x".repeat(60) } })) })).rejects.toMatchObject({ code: "result_invalid", message: expect.stringContaining("bytes") });
    expect(await done(fakeStudyResult("sensitivity"))).toBe(false);
    expect((await rowOf(study.id)).status).toBe("running");
  });

  it("failing sanitizes; a clean stop gives the study back; only an active study can be cancelled", async () => {
    const { study } = await ask(CLAIMING);
    await beginStudy(t.db, study.id, { engineVersion: FAKE_ENGINE_VERSION });
    expect(await releaseStudy(t.db, study.id)).toBe("queued");
    expect(await rowOf(study.id)).toMatchObject({ status: "queued", startedAt: null, pathsDone: 0, stage: null });
    await beginStudy(t.db, study.id, { engineVersion: FAKE_ENGINE_VERSION });
    expect(await failStudy(t.db, study.id, "engine_error", "a\u0000b" + "x".repeat(600))).toBe(true);
    const row = await rowOf(study.id);
    expect(row).toMatchObject({ status: "failed", errorCode: "engine_error" });
    expect(row.errorMessage!.length).toBeLessThanOrEqual(500);
    expect(await failStudy(t.db, study.id, "timeout")).toBe(false);
    expect(await releaseStudy(t.db, study.id)).toBe("inactive");
    await expect(requestStudyCancel(t.db, study.id, q)).rejects.toMatchObject({ status: 409, code: "study_not_active" });
    const again = (await ask(CLAIMING)).study.id;
    expect(await requestStudyCancel(t.db, again, q)).toMatchObject({ status: "cancelled" });
    expect(await beginStudy(t.db, again, { engineVersion: FAKE_ENGINE_VERSION })).toEqual({ skipped: true });
  });

  it("a running study silent for three minutes is stalled: its cancellation is immediate, and the sweep takes its job back", async () => {
    const { study } = await ask(CLAIMING);
    const claimed = await claimNextJob(t.db, "dead-worker");
    await beginStudy(t.db, study.id, { engineVersion: FAKE_ENGINE_VERSION });
    expect(await requeueStalledSimJobs(t.db)).toEqual({ requeued: 0, failed: 0 });
    const old = sql`now() - interval '3 minutes'`;
    await t.db.update(planStudy).set({ progressAt: old }).where(eq(planStudy.id, study.id));
    await t.db.update(job).set({ startedAt: old }).where(eq(job.id, claimed!.id));
    expect(await getStudy(t.db, study.id, q)).toMatchObject({ stalled: true });
    expect(await requeueStalledSimJobs(t.db)).toEqual({ requeued: 1, failed: 0 });
    expect((await t.db.select().from(job))[0]).toMatchObject({ status: "queued" });
    expect(await requestStudyCancel(t.db, study.id, q)).toMatchObject({ status: "cancelled" });
  });

  it("a study whose job failed while it was active is failed worker_crashed, or cancelled when that was asked", async () => {
    for (const cancelled of [false, true]) {
      const { study } = await ask(CLAIMING);
      const claimed = await claimNextJob(t.db, "dead-worker");
      await beginStudy(t.db, study.id, { engineVersion: FAKE_ENGINE_VERSION });
      expect(await failOrphanedStudies(t.db)).toEqual([]);
      if (cancelled) await requestStudyCancel(t.db, study.id, q);
      await t.db.update(job).set({ attempts: 2, status: "failed" }).where(eq(job.id, claimed!.id));
      expect(await failOrphanedStudies(t.db)).toEqual(cancelled ? [] : [study.id]);
      expect(await rowOf(study.id)).toMatchObject(cancelled ? { status: "cancelled" } : { status: "failed", errorCode: "worker_crashed" });
    }
  });

  it("retention: the newest 5 finished and 2 failed or cancelled per kind; another kind's stay", async () => {
    const other = await finished(QUESTIONS.sensitivity);
    const done: string[] = [];
    for (let i = 0; i < KEEP_STUDIES + 1; i++) done.push(await finished(CLAIMING));
    const ended: string[] = [];
    for (let i = 0; i < KEEP_FAILED_STUDIES + 1; i++) {
      const { study } = await ask(CLAIMING, { force: true });
      ended.push(study.id);
      await cancelStudy(t.db, study.id);
    }
    const left = (await t.db.select({ id: planStudy.id }).from(planStudy)).map((r) => r.id).sort();
    expect(left).toEqual([other, ...done.slice(1), ...ended.slice(1)].sort());
  });

  it("deleting: not while active, and audited", async () => {
    const { study } = await ask(CLAIMING);
    await expect(deleteStudy(t.db, study.id, ctx())).rejects.toMatchObject({ status: 409, code: "study_active" });
    await cancelStudy(t.db, study.id);
    await deleteStudy(t.db, study.id, ctx());
    await expect(getStudy(t.db, study.id, q)).rejects.toMatchObject({ status: 404 });
    await expect(deleteStudy(t.db, study.id, ctx())).rejects.toMatchObject({ status: 404 });
    const [entry] = await t.db.select().from(auditLog).where(and(eq(auditLog.entity, "plan_study"), eq(auditLog.entityId, study.id)));
    expect(entry).toMatchObject({ action: "delete", before: { scenarioId: base, kind: "claiming", status: "cancelled" }, after: null });
  });

  describe("applyStudy: the saved scenario is the plan the study scored (hash equal)", () => {
    for (const [kind, key] of Object.entries(FAKE_STUDY_CHOICE) as Array<[keyof typeof FAKE_STUDY_CHOICE, string]>) {
      it(kind, async () => {
        // From a scenario with changes of its own, which must survive.
        const edited = structuredClone(doc);
        edited.people.p1.retirementMonth = "2034-02";
        const from = await createScenario(t.db, { name: `From ${kind}`, doc: edited, profileRevision: 1, settings: { ...defaultRunSettings(), seed: 77 } }, q, ctx());
        const studyId = await finished(QUESTIONS[kind], { scenarioId: from.id });
        const saved = await applyStudy(t.db, studyId, { candidateKey: key, name: `Saved ${kind}` }, q, ctx());
        expect(saved.notes).toContain(studyId);

        const { source, base: frozen } = StudyInput.parse((await rowOf(studyId)).input);
        const effective = effectiveProfileDoc(source.doc, source.overrides);
        if (!effective.ok) throw new Error(effective.message);
        const change = chosenChange(fakeStudyResult(kind), key, { doc: effective.doc, settings: source.settings, startMonth: frozen.plan.startMonth })!;
        const { engineVersion: _version, ...facts } = q.env;
        const scored = createStudyResolver(source, facts)(change.patch, change.settings);
        const mine = await freezeScenario(q, await requireProfile(t.db), await loadScenario(t.db, saved.id));
        expect(mine.inputHash).toBe(await inputHash(scored.input!));
        expect(mine.inputHash).not.toBe(await inputHash(frozen));
        expect(mine.input!.settings.seed).toBe(77);
        // The study's own scenario is untouched.
        expect((await loadScenario(t.db, from.id)).revision).toBe(from.revision);
        await t.db.delete(planStudy);
        await t.db.delete(scenario).where(inArray(scenario.id, [from.id, saved.id]));
      });
    }

    it("refusals: not finished, no such choice, nothing to choose, a name taken", async () => {
      const apply = (id: string, candidateKey: string, name = "New") => applyStudy(t.db, id, { candidateKey, name }, q, ctx());
      const { study } = await ask(CLAIMING);
      await expect(apply(study.id, "late")).rejects.toMatchObject({ status: 409, code: "study_not_done" });
      await finishFakeStudy(t.db, study.id, fakeStudyResult("claiming"));
      for (const key of ["refused", "nothing"]) await expect(apply(study.id, key)).rejects.toMatchObject({ status: 409, code: "candidate_not_scored" });
      const [taken] = await t.db.select().from(scenario).where(eq(scenario.id, base));
      await expect(apply(study.id, "late", taken!.name)).rejects.toMatchObject({ status: 409 });
      await expect(apply(await finished(QUESTIONS.sensitivity), "plan")).rejects.toMatchObject({ code: "candidate_not_scored" });
      await expect(apply("b0000000-0000-4000-8000-000000000001", "late")).rejects.toMatchObject({ status: 404 });
    });

    it("an edited scenario is stale unless accepted; then its edit is kept under the choice", async () => {
      const from = await createScenario(t.db, { name: "Edited later" }, q, ctx());
      const studyId = await finished(CLAIMING, { scenarioId: from.id });
      const settings = { ...defaultRunSettings(), seed: 5 };
      await updateScenario(t.db, from.id, { expectedRevision: from.revision, settings }, q, ctx());
      await expect(applyStudy(t.db, studyId, { candidateKey: "late", name: "Late" }, q, ctx())).rejects.toMatchObject({ status: 409, code: "study_stale" });
      const saved = await applyStudy(t.db, studyId, { candidateKey: "late", name: "Late", acceptStale: true }, q, ctx());
      const row = await loadScenario(t.db, saved.id);
      expect(row.settings).toMatchObject({ seed: 5 });
      // The profile already claims at a whole year, so only the years differ from it.
      expect(row.overrides).toEqual({ socialSecurity: { p1: { claimAge: { years: 70 } } } });
      await t.db.delete(planStudy);
      await t.db.delete(scenario).where(inArray(scenario.id, [from.id, saved.id]));
    });

    it("notes, a new name and an edit that was undone leave a study's choice free to save; a moved balance is not an edit", async () => {
      const from = await createScenario(t.db, { name: "Renamed later" }, q, ctx());
      const studyId = await finished(CLAIMING, { scenarioId: from.id });
      const made: string[] = [from.id];
      const save = async (name: string) => {
        const { id } = await applyStudy(t.db, studyId, { candidateKey: "late", name }, q, ctx());
        made.push(id);
      };
      const edit = async (change: Parameters<typeof updateScenario>[2]) => updateScenario(t.db, from.id, change, q, ctx());
      const revision = async () => (await loadScenario(t.db, from.id)).revision;
      await edit({ expectedRevision: await revision(), notes: "Only a note" });
      await save("After the note");
      await edit({ expectedRevision: await revision(), name: "Renamed" });
      await save("After the rename");
      await edit({ expectedRevision: await revision(), settings: { ...defaultRunSettings(), seed: 5 } });
      await expect(save("Edited")).rejects.toMatchObject({ code: "study_stale" });
      await edit({ expectedRevision: await revision(), settings: defaultRunSettings() });
      expect((await getStudy(t.db, studyId, q)).current).toBe(true);
      await save("After the undo");
      // The profile saved again with another value and back: its revision moves, its content does not.
      const profile = async (over: Partial<RetirementProfileDoc>) =>
        putProfile(t.db, { ...q, doc: { ...doc, ...over }, expectedRevision: (await requireProfile(t.db)).row.revision }, ctx());
      await profile({ state: doc.state === "CO" ? "TX" : "CO" });
      await expect(save("Moved house")).rejects.toMatchObject({ code: "study_stale" });
      await profile({});
      await save("Back home");
      // One more dollar in Savings: the study is out of date, but nobody edited the plan.
      await t.db.update(balanceSnapshot).set({ balanceCents: 2000100n }).where(eq(balanceSnapshot.accountId, seed.accounts.S));
      const asked = await requestStudy(t.db, { ...q, scenarioId: from.id, question: CLAIMING }, ctx());
      await cancelStudy(t.db, asked.study.id);
      expect((await getStudy(t.db, studyId, q)).current).toBe(false);
      await save("A dollar later");
      await t.db.update(balanceSnapshot).set({ balanceCents: 2000000n }).where(eq(balanceSnapshot.accountId, seed.accounts.S));
      const back = await requestStudy(t.db, { ...q, scenarioId: from.id, question: CLAIMING }, ctx());
      if (back.created) await cancelStudy(t.db, back.study.id);
      await t.db.delete(planStudy);
      await t.db.delete(scenario).where(inArray(scenario.id, made));
    });

    it("a choice about someone who left the plan, or who claims already, is refused in words, accepted as stale or not", async () => {
      const couple = structuredClone(doc);
      couple.people.p2 = { ...structuredClone(doc.people.p1), name: "Sam" };
      const solo = structuredClone(doc);
      delete solo.people.p2;
      delete solo.socialSecurity.p2;
      couple.socialSecurity.p2 = structuredClone(doc.socialSecurity.p1);
      const from = await createScenario(t.db, { name: "Couple", doc: couple, profileRevision: (await requireProfile(t.db)).row.revision }, q, ctx());
      const claimBoth = fakeStudyResult("claiming");
      for (const c of claimBoth.candidates) if (c.label.type === "claiming") c.label.ages = [...c.label.ages, { personId: "p2", years: 70, months: 0 }];
      const claiming = (await ask(CLAIMING, { scenarioId: from.id, force: true })).study.id;
      expect(await finishFakeStudy(t.db, claiming, claimBoth)).toBe(true);
      const retireBoth = fakeStudyResult("earliest_retirement");
      if (retireBoth.answer?.kind !== "earliest_retirement") throw new Error("not a retirement answer");
      for (const o of retireBoth.answer.options) o.ages = [...o.ages, { personId: "p2", age: 60 }];
      const retiring = (await ask(QUESTIONS.earliest_retirement, { scenarioId: from.id, force: true })).study.id;
      expect(await finishFakeStudy(t.db, retiring, retireBoth)).toBe(true);

      const refused = async (id: string, candidateKey: string, message: string) => {
        for (const acceptStale of [false, true]) {
          await expect(applyStudy(t.db, id, { candidateKey, name: "Never", acceptStale }, q, ctx())).rejects.toMatchObject({ status: 409, code: "choice_not_applicable", message });
        }
      };
      const receiving = structuredClone(couple);
      receiving.socialSecurity.p2 = { mode: "receiving", monthlyCents: "200000", asOfYear: 2026, startedMonth: "2025-01" };
      const set = async (next: RetirementProfileDoc) =>
        updateScenario(t.db, from.id, { expectedRevision: (await loadScenario(t.db, from.id)).revision, doc: next, profileRevision: (await requireProfile(t.db)).row.revision }, q, ctx());
      await set(receiving);
      await refused(claiming, FAKE_STUDY_CHOICE.claiming, "Sam has no claiming age to choose in this plan any more; run the study again");
      await set(solo);
      await refused(claiming, FAKE_STUDY_CHOICE.claiming, "Sam is no longer in this plan; run the study again");
      await refused(retiring, FAKE_STUDY_CHOICE.earliest_retirement, "Sam is no longer in this plan; run the study again");
      await t.db.delete(planStudy);
      await t.db.delete(scenario).where(eq(scenario.id, from.id));
    });
  });

  describe("requestComparisonRuns (route 32)", () => {
    const newest = async (scenarioId: string) => (await t.db.select().from(simRun).where(eq(simRun.scenarioId, scenarioId)).orderBy(desc(simRun.createdAt)).limit(1))[0]!;

    it("runs both on one baseline so that they pair, even where one had a run from an earlier day; settings that prevent pairing are named", async () => {
      const heirs = defaultRunSettings();
      heirs.wealth.heirTaxBp = 1200;
      const other = await createScenario(t.db, { name: "Heirs", settings: heirs }, q, ctx());
      const { run: old } = await requestRun(t.db, { ...q, scenarioId: base }, ctx());
      await drainFakeRuns(t.db);
      const tomorrow = { ...q, today: "2026-10-15", now: new Date(q.now.getTime() + 86_400_000) };
      const r = await requestComparisonRuns(t.db, { ...tomorrow, scenarioIds: [base, other.id] }, ctx());
      expect(r.warnings).toEqual([]);
      expect(r.runs.map((x) => x.scenarioId)).toEqual([base, other.id]);
      // The old run has the same input on another day's baseline: it would never pair, so it is not reused.
      expect(r.runs[0]!.id).not.toBe(old.id);
      expect((await newest(base)).inputHash).toBe(old.inputHash);
      await drainFakeRuns(t.db);
      expect((await compareScenarios(t.db, { ...tomorrow, scenarioIds: [base, other.id] })).pairing).toEqual({ paired: true, reasons: [] });
      // Asked again, the finished runs answer.
      expect((await requestComparisonRuns(t.db, { ...tomorrow, scenarioIds: [base, other.id] }, ctx())).runs.map((x) => x.id)).toEqual(r.runs.map((x) => x.id));
      const seeded = await createScenario(t.db, { name: "Seeded", settings: { ...defaultRunSettings(), seed: 3 } }, q, ctx());
      const warned = await requestComparisonRuns(t.db, { ...tomorrow, scenarioIds: [base, seeded.id] }, ctx());
      expect(warned.warnings).toMatchObject([{ code: "seed_differs", scenarioId: seeded.id, other: "3" }]);
      await t.db.delete(simRun);
      await t.db.delete(scenario).where(inArray(scenario.id, [other.id, seeded.id]));
    });

    it("all or none: one plan that cannot run is named and nothing is queued", async () => {
      const bad = await createScenario(t.db, { name: "Refused", settings: { ...defaultRunSettings(), seed: 4294967295 } }, q, ctx());
      await expect(requestComparisonRuns(t.db, { ...q, scenarioIds: [base, bad.id] }, ctx())).rejects.toMatchObject({ status: 409, code: "plan_incomplete", message: expect.stringMatching(/^Refused: /) });
      expect(await t.db.select().from(simRun)).toEqual([]);
      expect(await t.db.select().from(job)).toEqual([]);
      await t.db.delete(scenario).where(eq(scenario.id, bad.id));
    });
  });
});
