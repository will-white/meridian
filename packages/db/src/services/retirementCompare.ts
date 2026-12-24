import { and, desc, eq, inArray } from "drizzle-orm";
import {
  compareRuns,
  decodeI16le,
  decodeI64le,
  MAX_COMPARED_SCENARIOS,
  MIN_COMPARED_SCENARIOS,
  planChanges,
  settingsChanges,
  upgradeSimInput,
  upgradeSimSummary,
  type ComparedRun,
  type ComparisonResponse,
  type SimRunSeriesKind,
  type SimSummary,
} from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { simRun, simRunSeries } from "../schema/index.js";
import { PlanError } from "./audit.js";
import {
  checkToday,
  freezeScenario,
  isCurrentRun,
  loadScenario,
  requireProfile,
  RUN_VIEW_COLUMNS,
  scenarioChanges,
  scenarioRunViews,
  scenarioSettings,
  scenarioSummary,
  toSimRunView,
  type PlannerQuery,
  type RunViewRow,
} from "./retirementStore.js";

/**
 * Scenarios side by side (docs/design/phase-5/optimizers.md §11): each one's newest finished run
 * with its per-path series, handed to the pure `compareRuns`, and what differs between the plans as
 * they are now. Reads only.
 */

export interface CompareQuery extends PlannerQuery {
  /** Two to four different scenarios; the first is the one the others are measured against. */
  scenarioIds: readonly string[];
}

interface FinishedRun {
  view: RunViewRow;
  summary: SimSummary;
  /** Absent when its series are gone (a run pruned while this was reading). */
  compared?: ComparedRun;
}

async function newestFinishedRun(db: DbOrTx, scenarioId: string): Promise<FinishedRun | undefined> {
  const [row] = await db
    .select({ ...RUN_VIEW_COLUMNS, input: simRun.input, summary: simRun.summary })
    .from(simRun)
    .where(and(eq(simRun.scenarioId, scenarioId), eq(simRun.status, "done")))
    .orderBy(desc(simRun.finishedAt), desc(simRun.id))
    .limit(1);
  if (row === undefined) return undefined;
  const { input, summary, ...view } = row;
  const kinds: SimRunSeriesKind[] = ["ending_real_cents", "depletion_year", "ending_deferred_real_cents", "lifetime_tax_real_cents", "lifetime_charges_real_cents"];
  const rows = await db
    .select({ kind: simRunSeries.kind, data: simRunSeries.data })
    .from(simRunSeries)
    .where(and(eq(simRunSeries.runId, row.id), inArray(simRunSeries.kind, kinds)));
  const bytes = new Map(rows.map((r) => [r.kind, r.data]));
  const cents = (kind: SimRunSeriesKind) => (bytes.has(kind) ? decodeI64le(bytes.get(kind)!) : undefined);
  const out: FinishedRun = { view: view as RunViewRow, summary: upgradeSimSummary(summary) };
  const endingReal = cents("ending_real_cents");
  const depletion = bytes.get("depletion_year");
  if (endingReal !== undefined && depletion !== undefined) {
    out.compared = {
      input: upgradeSimInput(input),
      engineVersion: row.engineVersion ?? "",
      endingReal,
      depletionYear: decodeI16le(depletion),
      endingDeferredReal: cents("ending_deferred_real_cents"),
      lifetimeTaxReal: cents("lifetime_tax_real_cents"),
      lifetimeChargesReal: cents("lifetime_charges_real_cents"),
    };
  }
  return out;
}

/** Route 31: `400 validation` unless two to four different scenarios are named. */
export async function compareScenarios(db: DbOrTx, q: CompareQuery): Promise<ComparisonResponse> {
  checkToday(q.today);
  const ids = q.scenarioIds;
  if (new Set(ids).size !== ids.length || ids.length < MIN_COMPARED_SCENARIOS || ids.length > MAX_COMPARED_SCENARIOS) {
    throw new PlanError(400, "validation", `Choose ${MIN_COMPARED_SCENARIOS} to ${MAX_COMPARED_SCENARIOS} different scenarios to compare`);
  }
  const profile = await requireProfile(db);
  const views = await scenarioRunViews(db, ids);
  const columns = [];
  for (const id of ids) {
    const sc = await loadScenario(db, id);
    const frozen = await freezeScenario(q, profile, sc);
    const run = await newestFinishedRun(db, id);
    columns.push({ sc, frozen, run });
  }
  const { pairing, pairs } = compareRuns(columns.map(({ sc, run }) => ({ scenarioId: sc.id, run: run?.compared })));
  const first = columns[0]!;
  return {
    scenarios: columns.map(({ sc, frozen, run }) => ({
      scenario: scenarioSummary(sc, scenarioChanges(profile, sc).length, views.get(sc.id), frozen.inputHash, q.env),
      run: run === undefined ? null : toSimRunView(run.view, isCurrentRun(run.view, frozen.inputHash, q.env)),
      summary: run?.summary ?? null,
    })),
    pairing,
    pairs,
    changes: columns.slice(1).map(({ sc, frozen }) => ({
      scenarioId: sc.id,
      plan: first.frozen.doc === undefined || frozen.doc === undefined ? null : planChanges(first.frozen.doc, frozen.doc),
      settings: settingsChanges(scenarioSettings(first.sc), scenarioSettings(sc)),
    })),
  };
}
