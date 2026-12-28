import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { changedFields, changeStanding, netChanges, parseCellEntityId, PLAN_HISTORY_ENTITIES, type AuditEntity, type AuditState, type IsoDate, type NetChange } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { account, auditLog, category, categoryGroup, householdSetting, monthPlan, recurring, savingsGoal } from "../schema/index.js";
import { PlanError, type AuditContext } from "./audit.js";
import { assertCategoryNameFree, categoryAuditJson, patchCategory, removeCategory, restoreCategory, type RestoreCategoryInput } from "./categories.js";
import { categoryGroupAuditJson, patchCategoryGroup, removeCategoryGroup, restoreCategoryGroup } from "./categoryGroups.js";
import { goalAuditJson, patchGoal, removeGoal, restoreGoal, type UpdateGoalInput } from "./goals.js";
import { applyPlanCellEdits, planCellAuditJson, type PlanCellEditInput } from "./plan.js";
import { deleteRecurring, recurringAuditJson, restoreRecurring, restoreRecurringFields, type RecurringSnapshot } from "./recurring.js";
import { householdSettingAuditJson, patchHouseholdSetting, type HouseholdSettingPatch } from "./settings.js";

/**
 * Undo one batch of the plan's edit history (Phase 2 plan audit decision A30): everything one
 * request changed among plan cells, categories, groups, goals, recurring items and settings goes
 * back to what its audit entries recorded, in one transaction and one new audit batch, so an undo
 * is whole or not made, and can itself be undone. What was created is removed under the same rules
 * as on its own page (a category in use is not), and what was deleted comes back under its own id.
 */

/** Undos take turns, so two of the same batch cannot both find it applied ("MRUN"). */
const UNDO_LOCK = 0x4d52554e;

export interface UndoBatchInput {
  batchId: string;
  /** Only the entity with this id (one plan cell). */
  entityId?: string;
  /** Put the values back although they changed again since. */
  force?: boolean;
}

export interface UndoBatchContext extends AuditContext {
  today: IsoDate;
  now: Date;
}

const CENTS = new Set(["targetCents", "startingCents", "monthlyContributionCents", "expectedCents", "toleranceCents", "lowBalanceThresholdCents", "rebalanceMinTradeCents"]);

/** Audit JSON back to stored values: cents are decimal strings there. Only the given keys, when recorded. */
function stored<T>(state: AuditState, keys: readonly string[]): T {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = state[k];
    if (v === undefined) continue;
    out[k] = CENTS.has(k) && typeof v === "string" ? BigInt(v) : v;
  }
  return out as T;
}

const CATEGORY_KEYS = ["id", "name", "bucket", "hidden", "groupId", "position", "rolloverMode", "rolloverFromMonth"] as const;
const GROUP_KEYS = ["id", "name", "bucket", "position", "hidden"] as const;
const GOAL_KEYS = ["id", "name", "categoryId", "targetCents", "targetDate", "linkedAccountId", "monthlyContributionCents", "startMonth", "startingCents", "status"] as const;
const RECURRING_KEYS = [
  "id", "payeeId", "categoryId", "accountId", "transferAccountId", "name", "cadence", "anchorDay", "anchorDay2", "anchorMonth", "anchorDate",
  "expectedCents", "toleranceCents", "amountMode", "amountLocked", "scheduleLocked", "source", "status", "statusReason", "notes",
] as const;

/** The entity as its audit entries describe it, now; null when it does not exist. */
async function currentState(tx: DbOrTx, entity: AuditEntity, id: string): Promise<AuditState | null> {
  switch (entity) {
    case "month_plan": {
      const cell = parseCellEntityId(id);
      if (!cell) return null;
      const [row] = await tx.select().from(monthPlan).where(and(eq(monthPlan.categoryId, cell.categoryId), eq(monthPlan.month, cell.month)));
      return row ? planCellAuditJson(row) : null;
    }
    case "category": {
      const [row] = await tx.select().from(category).where(eq(category.id, id));
      return row ? categoryAuditJson(row) : null;
    }
    case "category_group": {
      const [row] = await tx.select().from(categoryGroup).where(eq(categoryGroup.id, id));
      return row ? categoryGroupAuditJson(row) : null;
    }
    case "savings_goal": {
      const [row] = await tx.select().from(savingsGoal).where(eq(savingsGoal.id, id));
      return row ? goalAuditJson(row) : null;
    }
    case "recurring": {
      const [row] = await tx.select().from(recurring).where(eq(recurring.id, id));
      return row ? recurringAuditJson(row) : null;
    }
    case "household_setting": {
      const [row] = await tx.select().from(householdSetting).where(eq(householdSetting.id, 1));
      return row ? householdSettingAuditJson(row) : null;
    }
    default:
      return null;
  }
}

const nameOf = (c: NetChange): string => {
  const name = c.before?.["name"] ?? c.after?.["name"];
  return typeof name === "string" ? `"${name}"` : "This item";
};

type CellAudit = ReturnType<typeof planCellAuditJson>;
const EMPTY_CELL: CellAudit = planCellAuditJson({ plannedCents: null, plannedSource: null, rolloverMode: null, carriedInOverrideCents: null, note: null });
/** A planned value, where it came from and the charges it counts are one value: they are compared and put back together. */
const PLANNED_FIELDS = ["plannedCents", "source", "frozenChargeIds"];

/** A cell without a row is an empty cell, so what a batch did to one is always a change of some of its values. */
function cellChange(c: NetChange): NetChange {
  const before = { ...EMPTY_CELL, ...c.before };
  const after = { ...EMPTY_CELL, ...c.after };
  const fields = changedFields(before, after);
  return { ...c, before, after, fields: fields.some((f) => PLANNED_FIELDS.includes(f)) ? [...new Set([...PLANNED_FIELDS, ...fields])] : fields };
}

/** The edit that puts back the values of a plan cell its batch changed; the others stay as they are now. */
function cellEdit(c: NetChange): PlanCellEditInput {
  const cell = parseCellEntityId(c.entityId);
  if (!cell) throw new PlanError(409, "not_undoable", "That entry does not name a plan cell");
  const b = c.before as CellAudit;
  const cents = (v: string | null) => (v === null ? null : BigInt(v));
  const has = (field: string) => c.fields.includes(field);
  return {
    ...cell,
    ...(has("plannedCents") ? { plannedCents: cents(b.plannedCents), source: b.source ?? "manual", frozenChargeIds: b.frozenChargeIds ?? null } : {}),
    ...(has("rolloverMode") ? { rolloverMode: b.rolloverMode } : {}),
    ...(has("carriedInOverrideCents") ? { carriedInOverrideCents: cents(b.carriedInOverrideCents) } : {}),
    ...(has("note") ? { note: b.note } : {}),
  };
}

/** A list of ids an audit entry carries beside the entity's own columns; empty in entries from before it was recorded. */
function idList(state: AuditState, key: string): string[] {
  const v = state[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

async function undoCategory(tx: DbOrTx, c: NetChange, ctx: UndoBatchContext, audit: AuditContext): Promise<void> {
  if (c.before === null) return removeCategory(tx, c.entityId, audit);
  if (c.after === null) return restoreCategory(tx, stored(c.before, CATEGORY_KEYS), idList(c.before, "defaultForPayeeIds"), audit);
  // A category moved back to its old group takes its old place there, also when the place's number did not change.
  const moved = c.fields.includes("groupId") || c.fields.includes("bucket");
  const patch = stored<RestoreCategoryInput>(c.before, moved ? [...new Set([...c.fields, "bucket", "groupId", "position"])] : c.fields);
  if (patch.name !== undefined) await assertCategoryNameFree(tx, patch.name, c.entityId);
  await patchCategory(tx, c.entityId, patch, { ...audit, today: ctx.today }, { exact: true });
}

async function undoGroup(tx: DbOrTx, c: NetChange, audit: AuditContext): Promise<void> {
  if (c.before === null) return removeCategoryGroup(tx, c.entityId, audit);
  if (c.after === null) return restoreCategoryGroup(tx, stored(c.before, GROUP_KEYS), audit);
  await patchCategoryGroup(tx, c.entityId, stored(c.before, c.fields), audit);
}

async function undoGoal(tx: DbOrTx, c: NetChange, audit: AuditContext): Promise<void> {
  if (c.before === null) return removeGoal(tx, c.entityId, audit);
  if (c.after === null) return restoreGoal(tx, stored(c.before, GOAL_KEYS), audit);
  await patchGoal(tx, c.entityId, stored<UpdateGoalInput>(c.before, c.fields), audit);
}

/** Beside a recurring item's columns: the default category a confirm gave its payee. Its own later change is no reason to ask. */
const PAYEE_DEFAULT = "payeeDefaultCategoryId";

async function undoRecurring(tx: DbOrTx, c: NetChange, ctx: UndoBatchContext, audit: AuditContext): Promise<void> {
  if (c.before === null) {
    await deleteRecurring(tx, c.entityId, { audit });
    return;
  }
  if (c.after === null) return restoreRecurring(tx, stored<RecurringSnapshot>(c.before, RECURRING_KEYS), idList(c.before, "linkedTransactionIds"), ctx.today, ctx.now, audit);
  const payeeDefault = (state: AuditState) => (typeof state[PAYEE_DEFAULT] === "string" ? state[PAYEE_DEFAULT] : null);
  await restoreRecurringFields(tx, c.entityId, stored<Partial<RecurringSnapshot>>(c.before, c.fields), { from: payeeDefault(c.after), to: payeeDefault(c.before) }, ctx.today, ctx.now, audit);
}

async function undoSetting(tx: DbOrTx, c: NetChange, ctx: UndoBatchContext, audit: AuditContext): Promise<void> {
  const patch = stored<HouseholdSettingPatch>(c.before ?? {}, c.fields);
  if (patch.primaryAccountId) {
    const [row] = await tx.select({ id: account.id }).from(account).where(eq(account.id, patch.primaryAccountId));
    if (!row) throw new PlanError(409, "conflict", "The primary account of before this change no longer exists");
  }
  await patchHouseholdSetting(tx, patch, { ...audit, today: ctx.today });
}

/**
 * Undo a batch, or one entity of it. 404 when there is no such batch in the plan's history; 409
 * `already_undone` when everything stands as before it; 409 `changed_since` when the same values
 * changed again since and `force` is not set; otherwise the error of the rule that would be broken
 * (a created category in use, a name taken again), with nothing changed.
 */
export async function undoBatch(db: Db, input: UndoBatchInput, ctx: UndoBatchContext): Promise<{ undone: number }> {
  const audit: AuditContext = { userId: ctx.userId, batchId: ctx.batchId };
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${UNDO_LOCK})`);
    const rows = await tx
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.batchId, input.batchId), inArray(auditLog.entity, [...PLAN_HISTORY_ENTITIES]), input.entityId !== undefined ? eq(auditLog.entityId, input.entityId) : undefined))
      .orderBy(asc(auditLog.at), asc(auditLog.id));
    if (rows.length === 0) throw new PlanError(404, "not_found", "That change is not in the plan's history");
    // The query's order, to the microsecond, stands in for a JavaScript date's milliseconds.
    const net = netChanges(rows.map((r, i) => ({ ...r, at: String(i).padStart(12, "0") }))).map((c) => (c.entity === "month_plan" ? cellChange(c) : { ...c, fields: c.fields.filter((f) => f !== PAYEE_DEFAULT) }));
    // The categories this batch moved itself: being in a group it created is no change since.
    const own = new Set(net.filter((c) => c.entity === "category").map((c) => c.entityId));

    const todo: NetChange[] = [];
    let changed = 0;
    for (const c of net) {
      const current = (await currentState(tx, c.entity, c.entityId)) ?? (c.entity === "month_plan" ? { ...EMPTY_CELL } : null);
      const standing = changeStanding(c, current);
      if (standing === "undone") continue;
      if (standing === "changed" && c.before !== null && c.after !== null && current === null) {
        throw new PlanError(409, "gone", `${nameOf(c)} no longer exists; undo its deletion first`);
      }
      let since = standing === "changed";
      if (c.entity === "category_group" && c.before === null) {
        const members = await tx.select({ id: category.id }).from(category).where(eq(category.groupId, c.entityId));
        since ||= members.some((m) => !own.has(m.id));
      }
      if (since) changed++;
      todo.push(c);
    }
    if (todo.length === 0) throw new PlanError(409, "already_undone", "This change is already undone");
    if (changed > 0 && !input.force) {
      throw new PlanError(409, "changed_since", `${changed} of the ${todo.length} value${todo.length === 1 ? "" : "s"} of this change ${changed === 1 ? "was" : "were"} changed again since. Undoing it puts ${changed === 1 ? "that" : "those"} back to before this change too.`);
    }

    // Cells of a category this undo removes go first; the others after the category they belong to is as it was.
    const removed = new Set(todo.filter((c) => c.entity === "category" && c.before === null).map((c) => c.entityId));
    const cells = todo.filter((c) => c.entity === "month_plan").reverse();
    const early = cells.filter((c) => removed.has(parseCellEntityId(c.entityId)?.categoryId ?? ""));
    await applyPlanCellEdits(tx, early.map(cellEdit), { ...audit, today: ctx.today }, { exact: true });
    for (const c of todo) {
      if (c.entity === "category") await undoCategory(tx, c, ctx, audit);
      else if (c.entity === "category_group") await undoGroup(tx, c, audit);
      else if (c.entity === "savings_goal") await undoGoal(tx, c, audit);
      else if (c.entity === "recurring") await undoRecurring(tx, c, ctx, audit);
      else if (c.entity === "household_setting") await undoSetting(tx, c, ctx, audit);
    }
    await applyPlanCellEdits(tx, cells.filter((c) => !early.includes(c)).map(cellEdit), { ...audit, today: ctx.today }, { exact: true });
    return { undone: todo.length };
  });
}
