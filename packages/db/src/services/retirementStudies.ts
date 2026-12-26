import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  canonicalJson,
  choiceConflict,
  chosenChange,
  effectiveProfileDoc,
  freezeInput,
  mergePatch,
  sanitizeText,
  StudyInput,
  studyHash,
  StudyQuestion,
  StudyResult,
  type BaselineChange,
  type FrozenInput,
  type RetirementProfileDocInput,
  type ScenarioView,
  type StudyDetail,
  type StudyKind,
  type StudyRequestResponse,
  type StudyStage,
  type StudyView,
} from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { job, planStudy, scenario } from "../schema/index.js";
import { PlanError, writeAudit, type AuditContext } from "./audit.js";
import { enqueueJob } from "./jobs.js";
import { errorIssues, storeFreshBaseline } from "./retirementProfile.js";
import { createScenario } from "./retirementScenarios.js";
import {
  checkToday,
  freezeScenario,
  isCurrentRun,
  isUniqueViolation,
  loadProfile,
  loadScenario,
  progressBp,
  requireProfile,
  resolveContext,
  RUN_STALL_SECONDS,
  scenarioOverrides,
  scenarioSettings,
  type PlannerQuery,
  type ScenarioRow,
  type StoredProfile,
} from "./retirementStore.js";

/**
 * Studies (docs/design/phase-5/optimizers.md §6 to §8): one question about one scenario, answered by
 * the `retirement.study` job with many small runs. The lifecycle is `retirementRuns.ts`'s, with
 * these differences: one study is active at a time for the whole household, the result is one
 * document (`StudyResult`), and a finished study's choice can be saved as a new scenario
 * (`applyStudy`). A study never edits a plan (P9).
 */

const ACTIVE = ["queued", "running"] as const;
/** Finished studies kept per scenario and kind. */
export const KEEP_STUDIES = 5;
/** Failed or cancelled studies kept per scenario and kind. */
export const KEEP_FAILED_STUDIES = 2;
/** A stored result's JSON is at most this many bytes. */
export const MAX_STUDY_RESULT_BYTES = 512 * 1024;

// ---- The view ----

/** What a view reads: never the whole `input` or `result`; `stalled` on the database's clock, which writes `progress_at`. */
const STUDY_VIEW_COLUMNS = {
  id: planStudy.id,
  scenarioId: planStudy.scenarioId,
  scenarioName: planStudy.scenarioName,
  kind: planStudy.kind,
  params: sql<unknown>`${planStudy.input} -> 'params'`,
  status: planStudy.status,
  cancelRequested: planStudy.cancelRequested,
  stage: sql<StudyStage | null>`${planStudy.stage}`,
  pathsTotal: planStudy.pathsTotal,
  pathsDone: planStudy.pathsDone,
  seed: planStudy.seed,
  baselineAsOf: planStudy.baselineAsOf,
  dataVersion: planStudy.dataVersion,
  engineVersion: planStudy.engineVersion,
  studyHash: planStudy.studyHash,
  verdict: sql<StudyView["verdict"]>`${planStudy.result} ->> 'verdict'`,
  winner: sql<StudyView["winner"]>`jsonb_path_query_first(${planStudy.result}, '$.candidates[*] ? (@.key == $key).label', jsonb_build_object('key', ${planStudy.result} -> 'winnerKey'))`,
  answer: sql<StudyView["answer"]>`${planStudy.result} -> 'answer'`,
  errorCode: planStudy.errorCode,
  errorMessage: planStudy.errorMessage,
  createdAt: planStudy.createdAt,
  startedAt: planStudy.startedAt,
  finishedAt: planStudy.finishedAt,
  durationMs: planStudy.durationMs,
  stalled: sql<boolean>`(${planStudy.status} = 'running' and (${planStudy.progressAt} is null or ${planStudy.progressAt} < now() - ${sql.raw(`interval '${RUN_STALL_SECONDS} seconds'`)}))`,
};

async function selectViews(db: DbOrTx, where: ReturnType<typeof and>, limit: number) {
  return db.select(STUDY_VIEW_COLUMNS).from(planStudy).where(where).orderBy(desc(planStudy.createdAt), desc(planStudy.id)).limit(limit);
}
type StudyViewRow = Awaited<ReturnType<typeof selectViews>>[number];

function toStudyView(row: StudyViewRow, current: boolean): StudyView {
  const { kind, params, createdAt, startedAt, finishedAt, stalled, ...rest } = row;
  return {
    ...rest,
    question: StudyQuestion.parse({ kind, params }),
    stalled: stalled === true,
    progressBp: row.status === "done" ? 10_000 : progressBp(row.pathsDone, row.pathsTotal),
    createdAt: createdAt.toISOString(),
    startedAt: startedAt?.toISOString() ?? null,
    finishedAt: finishedAt?.toISOString() ?? null,
    current,
  };
}

// ---- Freezing a question ----

/** The study's input: the scenario as resolved, and what a candidate is resolved again from. */
function studyInput(q: PlannerQuery, profile: StoredProfile, sc: ScenarioRow, base: NonNullable<FrozenInput["input"]>, question: StudyQuestion): StudyInput {
  return {
    ...question,
    schemaVersion: 1,
    base,
    source: {
      doc: profile.doc,
      overrides: scenarioOverrides(sc),
      settings: scenarioSettings(sc),
      baseline: profile.baseline,
      today: q.today,
      meta: resolveContext(q, profile, sc).meta,
    },
  };
}

/** The views with their `current` flags: each scenario is frozen once, each question hashed on it. Nothing is written. */
async function withCurrent(db: DbOrTx, q: PlannerQuery, rows: readonly StudyViewRow[]): Promise<StudyView[]> {
  const profile = await loadProfile(db);
  const plans = new Map<string, { sc: ScenarioRow; frozen: FrozenInput }>();
  if (profile !== undefined) {
    const ids = [...new Set(rows.map((r) => r.scenarioId))];
    for (const sc of ids.length === 0 ? [] : await db.select().from(scenario).where(inArray(scenario.id, ids))) {
      plans.set(sc.id, { sc, frozen: await freezeScenario(q, profile, sc) });
    }
  }
  const out: StudyView[] = [];
  for (const row of rows) {
    const plan = plans.get(row.scenarioId);
    let hash: string | undefined;
    if (profile !== undefined && plan?.frozen.input !== undefined) {
      hash = await studyHash(studyInput(q, profile, plan.sc, plan.frozen.input, StudyQuestion.parse({ kind: row.kind, params: row.params })));
    }
    out.push(toStudyView(row, isCurrentRun({ inputHash: row.studyHash, engineVersion: row.engineVersion }, hash, q.env)));
  }
  return out;
}

async function studyView(db: DbOrTx, q: PlannerQuery, id: string): Promise<StudyView> {
  const [row] = await selectViews(db, eq(planStudy.id, id), 1);
  if (row === undefined) throw notFound();
  return (await withCurrent(db, q, [row]))[0]!;
}

const notFound = () => new PlanError(404, "not_found", "That study does not exist");

// ---- Requesting ----

export interface RequestStudyQuery extends PlannerQuery {
  scenarioId: string;
  question: StudyQuestion;
  /** Recompute the baseline first (default true), as `requestRun` does. */
  refresh?: boolean | undefined;
  /** Start a study even when a finished one answers the same question (default false). */
  force?: boolean | undefined;
}

/** Route 25. `created` is false when an active or finished study of this scenario already asks the same. */
export async function requestStudy(db: DbOrTx, q: RequestStudyQuery, audit: AuditContext): Promise<StudyRequestResponse> {
  checkToday(q.today);
  try {
    return await db.transaction(async (tx) => {
      let profile = await requireProfile(tx, { lock: true });
      const sc = await loadScenario(tx, q.scenarioId, { lock: true });
      let baselineChanges: BaselineChange[] = [];
      if (q.refresh ?? true) ({ profile, changes: baselineChanges } = await storeFreshBaseline(tx, q, profile, audit));
      const frozen = await freezeScenario(q, profile, sc);
      if (frozen.input === undefined) throw new PlanError(409, "plan_incomplete", errorIssues(frozen.issues)[0]?.message ?? "The plan cannot run yet");
      const input = studyInput(q, profile, sc, frozen.input, StudyQuestion.parse(q.question));
      const hash = await studyHash(input);
      const answered = (row: StudyViewRow): StudyRequestResponse => ({ study: toStudyView(row, isCurrentRun({ inputHash: hash, engineVersion: row.engineVersion }, hash, q.env)), created: false, reused: true, baselineChanges });

      // A study being cancelled is on its way out and never answers a new request.
      const cancelling = await tx
        .select({ id: planStudy.id })
        .from(planStudy)
        .where(and(inArray(planStudy.status, ACTIVE), eq(planStudy.cancelRequested, true)));
      for (const { id } of cancelling) await finishStudy(tx, id, { status: "cancelled" });
      const [active] = await selectViews(tx, inArray(planStudy.status, ACTIVE), 1);
      if (active !== undefined) {
        if (active.scenarioId === sc.id && active.studyHash === hash) return answered(active);
        throw new PlanError(409, "study_in_progress", `A study of "${active.scenarioName}" is still ${active.status}; cancel it or wait for it`);
      }
      if (!q.force) {
        const same = and(eq(planStudy.scenarioId, sc.id), eq(planStudy.studyHash, hash), eq(planStudy.status, "done"), eq(planStudy.engineVersion, q.env.engineVersion));
        const [done] = await selectViews(tx, same, 1);
        if (done !== undefined) return answered(done);
      }

      const { base } = input;
      const [row] = await tx
        .insert(planStudy)
        .values({
          scenarioId: sc.id,
          scenarioName: sc.name,
          kind: input.kind,
          status: "queued",
          input,
          studyHash: hash,
          seed: base.settings.seed,
          dataVersion: base.data.version,
          baselineAsOf: base.meta.asOf,
          profileRevision: profile.row.revision,
          scenarioRevision: sc.revision,
          createdBy: audit.userId,
        })
        .returning({ id: planStudy.id });
      const studyId = row!.id;
      const queued = await enqueueJob(tx, "retirement.study", { studyId, dedupeKey: `retirement.study:${studyId}` }, { dedupe: true, maxAttempts: 2 });
      await tx.update(planStudy).set({ jobId: queued.id }).where(eq(planStudy.id, studyId));
      const [view] = await selectViews(tx, eq(planStudy.id, studyId), 1);
      return { study: toStudyView(view!, true), created: true, reused: false, baselineChanges };
    });
  } catch (error) {
    if (isUniqueViolation(error, "plan_study_active_idx")) throw new PlanError(409, "study_in_progress", "Another study started meanwhile; reload");
    throw error;
  }
}

// ---- The job's side of the lifecycle ----

export type BeginStudyResult = { skipped: true } | { skipped: false; input: unknown; dataVersion: string };

/** Claims a study from path 0 (one left `running` by an attempt that died starts again), unless its cancellation was asked: then it is cancelled and the job skips. */
export async function beginStudy(db: DbOrTx, studyId: string, o: { engineVersion: string }): Promise<BeginStudyResult> {
  const [row] = await db
    .update(planStudy)
    .set({ status: "running", startedAt: sql`now()`, pathsDone: 0, pathsTotal: 0, stage: null, progressAt: sql`now()`, engineVersion: o.engineVersion })
    .where(and(eq(planStudy.id, studyId), inArray(planStudy.status, ACTIVE), eq(planStudy.cancelRequested, false)))
    .returning({ input: planStudy.input, dataVersion: planStudy.dataVersion });
  if (row !== undefined) return { skipped: false, ...row };
  await finishStudy(db, studyId, { status: "cancelled", onlyIfCancelRequested: true });
  return { skipped: true };
}

/** The heartbeat: paths done of the budget expected now, and whether to stop (cancellation asked, or no longer running). */
export async function reportStudyProgress(db: DbOrTx, studyId: string, p: { donePaths: number; totalPaths: number; stage: StudyStage }): Promise<boolean> {
  const [row] = await db
    .update(planStudy)
    .set({ pathsDone: p.donePaths, pathsTotal: p.totalPaths, stage: p.stage, progressAt: sql`now()` })
    .where(and(eq(planStudy.id, studyId), eq(planStudy.status, "running")))
    .returning({ cancelRequested: planStudy.cancelRequested });
  return row === undefined || row.cancelRequested;
}

/** A result that cannot be stored; the job fails the study with its code. */
export class StudyResultError extends Error {
  readonly code = "result_invalid";
  constructor(message: string) {
    super(message);
    this.name = "StudyResultError";
  }
}

/** Stores the answer of a `running` study and prunes; false, and nothing written, when it was cancelled or failed meanwhile. */
export async function completeStudy(db: DbOrTx, studyId: string, result: StudyResult, o: { paths: number; stage?: StudyStage; elapsedMs: number }): Promise<boolean> {
  const parsed = StudyResult.safeParse(result);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new StudyResultError(`the result does not parse at ${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(parsed.data), "utf8");
  if (bytes > MAX_STUDY_RESULT_BYTES) throw new StudyResultError(`the result is ${bytes} bytes (at most ${MAX_STUDY_RESULT_BYTES})`);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(planStudy)
      .set({
        status: "done",
        result: parsed.data,
        pathsDone: o.paths,
        pathsTotal: o.paths,
        ...(o.stage && { stage: o.stage }), // the heartbeat is throttled and may have missed the last one
        durationMs: Math.min(2_147_483_647, Math.max(0, Math.round(o.elapsedMs))),
        progressAt: sql`now()`,
        finishedAt: sql`now()`,
      })
      .where(and(eq(planStudy.id, studyId), eq(planStudy.status, "running"), eq(planStudy.kind, parsed.data.kind)))
      .returning({ scenarioId: planStudy.scenarioId, kind: planStudy.kind });
    if (row === undefined) return false;
    await pruneStudies(tx, row.scenarioId, row.kind);
    return true;
  });
}

/** Moves an active study to `failed` or `cancelled` and prunes; whether a row moved. */
async function finishStudy(db: DbOrTx, studyId: string, o: { status: "failed" | "cancelled"; errorCode?: string; errorMessage?: string | null; onlyIfCancelRequested?: boolean }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(planStudy)
      .set({
        status: o.status,
        ...(o.status === "failed" ? { errorCode: o.errorCode, errorMessage: o.errorMessage ?? null } : {}),
        finishedAt: sql`now()`,
        durationMs: sql`case when ${planStudy.startedAt} is null then null else least(2147483647, round(extract(epoch from (now() - ${planStudy.startedAt})) * 1000))::integer end`,
      })
      .where(and(eq(planStudy.id, studyId), inArray(planStudy.status, ACTIVE), o.onlyIfCancelRequested ? eq(planStudy.cancelRequested, true) : undefined))
      .returning({ scenarioId: planStudy.scenarioId, kind: planStudy.kind });
    if (row === undefined) return false;
    await pruneStudies(tx, row.scenarioId, row.kind);
    return true;
  });
}

/** Fails an active study with a code and a message, both sanitized; whether it was still active. */
export async function failStudy(db: DbOrTx, studyId: string, code: string, message?: string | null): Promise<boolean> {
  return finishStudy(db, studyId, { status: "failed", errorCode: sanitizeText(code, 64) || "engine_error", errorMessage: sanitizeText(message ?? "", 500) || null });
}

/** Cancels an active study (the job saw the cancellation); whether it was still active. */
export async function cancelStudy(db: DbOrTx, studyId: string): Promise<boolean> {
  return finishStudy(db, studyId, { status: "cancelled" });
}

/** Gives a study back to the queue because its worker is stopping cleanly; one being cancelled is cancelled instead. */
export async function releaseStudy(db: DbOrTx, studyId: string): Promise<"queued" | "cancelled" | "inactive"> {
  const [row] = await db
    .update(planStudy)
    .set({ status: "queued", startedAt: null, pathsDone: 0, pathsTotal: 0, stage: null, progressAt: null })
    .where(and(eq(planStudy.id, studyId), eq(planStudy.status, "running"), eq(planStudy.cancelRequested, false)))
    .returning({ id: planStudy.id });
  if (row !== undefined) return "queued";
  return (await finishStudy(db, studyId, { status: "cancelled", onlyIfCancelRequested: true })) ? "cancelled" : "inactive";
}

/** Studies still active although their job has failed (`failOrphanedSimRuns`' case): failed `worker_crashed`, or cancelled when that was asked. Returns the ids failed. */
export async function failOrphanedStudies(db: DbOrTx): Promise<string[]> {
  const rows = await db
    .select({ id: planStudy.id })
    .from(planStudy)
    .innerJoin(job, eq(job.id, planStudy.jobId))
    .where(and(inArray(planStudy.status, ACTIVE), eq(job.status, "failed")));
  const failed: string[] = [];
  for (const { id } of rows) {
    if (await finishStudy(db, id, { status: "cancelled", onlyIfCancelRequested: true })) continue;
    if (await failStudy(db, id, "worker_crashed", "The worker stopped during the last attempt at this study (it was restarted, or ran out of memory).")) failed.push(id);
  }
  return failed;
}

/** Retention, in the transaction that finishes a study: the newest 5 done and 2 failed or cancelled per scenario and kind. */
export async function pruneStudies(tx: DbOrTx, scenarioId: string, kind: StudyKind): Promise<void> {
  const beyond = (statuses: readonly string[], keep: number) => sql`
    delete from ${planStudy} where id in (
      select id from ${planStudy}
      where scenario_id = ${scenarioId} and kind = ${kind} and ${inArray(sql`status`, [...statuses])}
      order by finished_at desc nulls last, id desc
      offset ${keep}
    )`;
  await tx.execute(beyond(["done"], KEEP_STUDIES));
  await tx.execute(beyond(["failed", "cancelled"], KEEP_FAILED_STUDIES));
}

// ---- The API's side ----

export interface ListStudiesQuery extends PlannerQuery {
  scenarioId?: string | undefined;
  kind?: StudyKind | undefined;
  /** 1 to 50, default 20. */
  limit?: number | undefined;
}

/** Route 26: newest first, without results. */
export async function listStudies(db: DbOrTx, q: ListStudiesQuery): Promise<{ items: StudyView[] }> {
  checkToday(q.today);
  const where = and(q.scenarioId === undefined ? undefined : eq(planStudy.scenarioId, q.scenarioId), q.kind === undefined ? undefined : eq(planStudy.kind, q.kind));
  return { items: await withCurrent(db, q, await selectViews(db, where, Math.max(1, Math.min(50, Math.trunc(q.limit ?? 20))))) };
}

/** Route 27. */
export async function getStudy(db: DbOrTx, studyId: string, q: PlannerQuery): Promise<StudyDetail> {
  checkToday(q.today);
  const view = await studyView(db, q, studyId);
  const [row] = await db.select({ result: planStudy.result }).from(planStudy).where(eq(planStudy.id, studyId));
  return { ...view, result: row?.result == null ? null : StudyResult.parse(row.result) };
}

async function lockStudy(tx: DbOrTx, studyId: string): Promise<StudyViewRow> {
  const [row] = await tx.select(STUDY_VIEW_COLUMNS).from(planStudy).where(eq(planStudy.id, studyId)).for("update", { of: planStudy });
  if (row === undefined) throw notFound();
  return row;
}

/** Route 28: at once when queued or stalled, else asked of the worker, which stops within about a second. */
export async function requestStudyCancel(db: DbOrTx, studyId: string, q: PlannerQuery): Promise<StudyView> {
  checkToday(q.today);
  await db.transaction(async (tx) => {
    const study = await lockStudy(tx, studyId);
    if (study.status !== "queued" && study.status !== "running") throw new PlanError(409, "study_not_active", `That study is already ${study.status}`);
    if (study.status === "queued" || study.stalled) await finishStudy(tx, studyId, { status: "cancelled" });
    else await tx.update(planStudy).set({ cancelRequested: true }).where(eq(planStudy.id, studyId));
  });
  return studyView(db, q, studyId);
}

/** Route 29, audited. */
export async function deleteStudy(db: DbOrTx, studyId: string, audit: AuditContext): Promise<void> {
  await db.transaction(async (tx) => {
    const study = await lockStudy(tx, studyId);
    if (study.status === "queued" || study.status === "running") throw new PlanError(409, "study_active", "Cancel the study before deleting it");
    await tx.delete(planStudy).where(eq(planStudy.id, studyId));
    const { scenarioId, kind, status, studyHash: hash } = study;
    await writeAudit(tx, { ...audit, entity: "plan_study", entityId: studyId, action: "delete", before: { scenarioId, kind, status, studyHash: hash }, after: null });
  });
}

export interface ApplyStudyInput {
  /** A scored candidate, a scored retirement option, or `SAFE_SPENDING_KEY`. */
  candidateKey: string;
  name: string;
  /** Apply to the scenario as it is now although it, or the profile, was edited since the study. */
  acceptStale?: boolean | undefined;
}

/**
 * Whether the plan was edited since the study in a way its answer can depend on: the scenario's
 * document or settings differ, and with the study's own balances the same question would no longer
 * hash the same. Notes, names, an edit that was undone and balances that moved are no such edit.
 */
async function editedSince(study: { studyHash: string }, input: StudyInput, profile: StoredProfile, sc: ScenarioRow, q: PlannerQuery): Promise<boolean> {
  const { source } = input;
  const now = { doc: profile.doc, overrides: scenarioOverrides(sc), settings: scenarioSettings(sc) };
  const content = (s: Pick<StudyInput["source"], "doc" | "overrides" | "settings">) => {
    const effective = effectiveProfileDoc(s.doc, s.overrides);
    return effective.ok ? canonicalJson({ doc: effective.doc, settings: s.settings }) : null;
  };
  const before = content(source);
  if (before !== null && before === content(now)) return false;
  const { engineVersion: _engineVersion, ...facts } = q.env;
  const { baseline, today, meta } = source;
  const frozen = await freezeInput({ ...now, baseline }, { ...facts, today, meta });
  return frozen.input === undefined || (await studyHash({ ...input, base: frozen.input, source: { ...source, ...now } })) !== study.studyHash;
}

/**
 * Route 30: a new scenario from the study's scenario as it is now with the choice on top, made of
 * the same change the study scored (`chosenChange`). Balances that moved since do not count as an
 * edit: every plan moves with them. A choice about a person it no longer fits is refused in any case.
 */
export async function applyStudy(db: DbOrTx, studyId: string, input: ApplyStudyInput, q: PlannerQuery, audit: AuditContext): Promise<ScenarioView> {
  checkToday(q.today);
  return db.transaction(async (tx) => {
    const profile = await requireProfile(tx, { lock: true });
    const [study] = await tx.select().from(planStudy).where(eq(planStudy.id, studyId));
    if (study === undefined) throw notFound();
    if (study.status !== "done") throw new PlanError(409, "study_not_done", `That study is ${study.status}; its answer exists once it is done`);
    const sc = await loadScenario(tx, study.scenarioId, { lock: true });
    const effective = effectiveProfileDoc(profile.doc, scenarioOverrides(sc));
    if (!effective.ok) throw new PlanError(409, "plan_incomplete", `The scenario's changes no longer fit the profile at ${effective.path}: ${effective.message}`);
    const asked = StudyInput.parse(study.input);
    const { base, source } = asked;
    const result = StudyResult.parse(study.result);
    const conflict = choiceConflict(result, input.candidateKey, effective.doc);
    if (conflict !== undefined) {
      const studied = effectiveProfileDoc(source.doc, source.overrides);
      const people = { ...(studied.ok ? studied.doc.people : {}), ...effective.doc.people };
      const name = people[conflict.personId]?.name ?? "Someone in that choice";
      throw new PlanError(409, "choice_not_applicable", conflict.reason === "no_person" ? `${name} is no longer in this plan; run the study again` : `${name} has no claiming age to choose in this plan any more; run the study again`);
    }
    if (!input.acceptStale && (await editedSince(study, asked, profile, sc, q))) {
      throw new PlanError(409, "study_stale", "The plan was edited since this study ran; run it again, or apply its answer to the plan as it is now");
    }
    const change = chosenChange(result, input.candidateKey, { doc: effective.doc, settings: scenarioSettings(sc), startMonth: base.plan.startMonth });
    if (change === undefined) throw new PlanError(409, "candidate_not_scored", "That study has no such choice to save");
    return createScenario(
      tx,
      {
        name: input.name,
        notes: `Saved from study ${studyId} of "${study.scenarioName}": ${input.candidateKey}`,
        doc: mergePatch(effective.doc, change.patch) as RetirementProfileDocInput,
        profileRevision: profile.row.revision,
        settings: change.settings,
      },
      q,
      audit,
    );
  });
}
