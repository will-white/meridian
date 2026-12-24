import { and, asc, count, eq, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { addMonths, BUCKET_ORDER, isMonthKey, maxMonth, minMonth, monthKey, monthRange, type Bucket, type IsoDate, type MonthKey, type RolloverMode } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { category, categoryGroup, householdSetting, monthPlan, payee, recurring, rule, savingsGoal, split, transaction } from "../schema/index.js";
import { PlanError, writeAudit, type AuditContext } from "./audit.js";
import { applyPlanCellEdits, planCellAuditJson } from "./plan.js";
import { getHouseholdSetting, patchHouseholdSetting } from "./settings.js";

export const DEFAULT_CATEGORIES: Array<{ name: string; bucket: "income" | "bills" | "savings" | "spending" }> = [
  { name: "Paycheck", bucket: "income" },
  { name: "Interest & Dividends", bucket: "income" },
  { name: "Other Income", bucket: "income" },
  { name: "Rent / Mortgage", bucket: "bills" },
  { name: "Utilities", bucket: "bills" },
  { name: "Phone & Internet", bucket: "bills" },
  { name: "Insurance", bucket: "bills" },
  { name: "Subscriptions", bucket: "bills" },
  { name: "Loan Payment", bucket: "bills" },
  { name: "Savings", bucket: "savings" },
  { name: "Retirement Contribution", bucket: "savings" },
  { name: "Groceries", bucket: "spending" },
  { name: "Dining", bucket: "spending" },
  { name: "Fuel", bucket: "spending" },
  { name: "Transportation", bucket: "spending" },
  { name: "Shopping", bucket: "spending" },
  { name: "Entertainment", bucket: "spending" },
  { name: "Health", bucket: "spending" },
  { name: "Personal Care", bucket: "spending" },
  { name: "Home", bucket: "spending" },
  { name: "Gifts", bucket: "spending" },
  { name: "Travel", bucket: "spending" },
  { name: "Pets", bucket: "spending" },
  { name: "Fees & Charges", bucket: "spending" },
];

/** Insert the default categories when the table is empty (first run). */
export async function seedDefaultCategories(tx: DbOrTx): Promise<number> {
  const [row] = await tx.select({ n: count() }).from(category);
  if ((row?.n ?? 0) > 0) return 0;
  await tx.insert(category).values(DEFAULT_CATEGORIES).onConflictDoNothing();
  return DEFAULT_CATEGORIES.length;
}

// ---- Phase 2: groups, positions, rollover ----

/** The extended category shape (bigint twin of CategoryDetailView). */
export interface CategoryRow {
  id: string;
  name: string;
  bucket: Bucket;
  hidden: boolean;
  groupId: string | null;
  position: number;
  rolloverMode: RolloverMode;
  rolloverFromMonth: MonthKey | null;
  goalId: string | null;
}

type StoredCategory = typeof category.$inferSelect;

/** Audit shape of a category (the stored columns; goalId is derived and left out). */
export function categoryAuditJson(row: Pick<StoredCategory, "id" | "name" | "bucket" | "hidden" | "groupId" | "position" | "rolloverMode" | "rolloverFromMonth">) {
  return {
    id: row.id,
    name: row.name,
    bucket: row.bucket,
    hidden: row.hidden,
    groupId: row.groupId,
    position: row.position,
    rolloverMode: row.rolloverMode,
    rolloverFromMonth: row.rolloverFromMonth,
  };
}

const bucketRank = (b: Bucket): number => BUCKET_ORDER.indexOf(b);

function compareRows(a: CategoryRow & { groupPosition: number | null; groupName: string | null }, b: typeof a): number {
  if (a.bucket !== b.bucket) return bucketRank(a.bucket) - bucketRank(b.bucket);
  // Grouped rows first (by group position, name), then ungrouped rows.
  const ag = a.groupId === null ? 1 : 0;
  const bg = b.groupId === null ? 1 : 0;
  if (ag !== bg) return ag - bg;
  if (ag === 0) {
    if ((a.groupPosition ?? 0) !== (b.groupPosition ?? 0)) return (a.groupPosition ?? 0) - (b.groupPosition ?? 0);
    if ((a.groupName ?? "") !== (b.groupName ?? "")) return (a.groupName ?? "") < (b.groupName ?? "") ? -1 : 1;
  }
  if (a.position !== b.position) return a.position - b.position;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Every category (hidden included) in display order: bucket → groups by (position, name) → ungrouped; then (position, name). */
export async function listCategories(db: DbOrTx): Promise<CategoryRow[]> {
  const rows = await db
    .select({
      id: category.id,
      name: category.name,
      bucket: category.bucket,
      hidden: category.hidden,
      groupId: category.groupId,
      position: category.position,
      rolloverMode: category.rolloverMode,
      rolloverFromMonth: category.rolloverFromMonth,
      goalId: savingsGoal.id,
      groupPosition: categoryGroup.position,
      groupName: categoryGroup.name,
    })
    .from(category)
    .leftJoin(savingsGoal, eq(savingsGoal.categoryId, category.id))
    .leftJoin(categoryGroup, eq(categoryGroup.id, category.groupId))
    .orderBy(asc(category.name));
  return rows.sort(compareRows).map(({ groupPosition: _gp, groupName: _gn, ...r }) => r);
}

export async function getCategory(db: DbOrTx, id: string): Promise<CategoryRow | undefined> {
  const [row] = await db
    .select({
      id: category.id,
      name: category.name,
      bucket: category.bucket,
      hidden: category.hidden,
      groupId: category.groupId,
      position: category.position,
      rolloverMode: category.rolloverMode,
      rolloverFromMonth: category.rolloverFromMonth,
      goalId: savingsGoal.id,
    })
    .from(category)
    .leftJoin(savingsGoal, eq(savingsGoal.categoryId, category.id))
    .where(eq(category.id, id));
  return row;
}

async function requireGroup(tx: DbOrTx, groupId: string): Promise<typeof categoryGroup.$inferSelect> {
  const [group] = await tx.select().from(categoryGroup).where(eq(categoryGroup.id, groupId));
  if (!group) throw new PlanError(404, "not_found", "Category group not found");
  return group;
}

async function nextPosition(tx: DbOrTx, bucket: Bucket, groupId: string | null): Promise<number> {
  const [row] = await tx
    .select({ max: sql<number>`coalesce(max(${category.position}), 0)::int` })
    .from(category)
    .where(and(eq(category.bucket, bucket), groupId === null ? isNull(category.groupId) : eq(category.groupId, groupId)));
  return (row?.max ?? 0) + 1;
}

export interface CreateCategoryInput {
  name: string;
  bucket: Bucket;
  /** Must belong to `bucket` (400 `bucket_mismatch`). */
  groupId?: string | null;
}

/**
 * Insert a category inside the caller's transaction and return its id (the
 * goals service creates a category and its goal atomically). A hidden category
 * with the same name is un-hidden and returned instead (the Phase 1 behaviour);
 * a visible one is a 409.
 */
export async function insertCategory(tx: DbOrTx, input: CreateCategoryInput, ctx: AuditContext): Promise<string> {
  const name = input.name.trim();
  if (!name) throw new PlanError(400, "validation", "Name is required");
  const groupId = input.groupId ?? null;
  if (groupId !== null) {
    const group = await requireGroup(tx, groupId);
    if (group.bucket !== input.bucket) throw new PlanError(400, "bucket_mismatch", "Category bucket does not match group");
  }
  const [existing] = await tx.select().from(category).where(eq(category.name, name));
  if (existing) {
    if (!existing.hidden) throw new PlanError(409, "conflict", "A category with this name already exists");
    const [after] = await tx.update(category).set({ hidden: false }).where(eq(category.id, existing.id)).returning();
    await writeAudit(tx, { ...ctx, entity: "category", entityId: existing.id, action: "update", before: categoryAuditJson(existing), after: categoryAuditJson(after!) });
    return existing.id;
  }
  const position = await nextPosition(tx, input.bucket, groupId);
  const [row] = await tx.insert(category).values({ name, bucket: input.bucket, groupId, position }).returning();
  await writeAudit(tx, { ...ctx, entity: "category", entityId: row!.id, action: "create", before: null, after: categoryAuditJson(row!) });
  return row!.id;
}

/** Create a category at the end of its group (or of the bucket's ungrouped rows). Audited. */
export async function createCategory(db: Db, input: CreateCategoryInput, ctx: AuditContext): Promise<CategoryRow> {
  const id = await db.transaction((tx) => insertCategory(tx, input, ctx));
  return (await getCategory(db, id))!;
}

export interface UpdateCategoryInput {
  name?: string;
  bucket?: Bucket;
  hidden?: boolean;
  /** null = ungrouped. Must belong to the (new) bucket. */
  groupId?: string | null;
  rolloverMode?: RolloverMode;
  /** The chain start; defaults to the current month when a carrying mode is first enabled. */
  rolloverFromMonth?: MonthKey | null;
}

/** An undo's patch (planUndo.ts): the values are stored as they were, the position included. */
export interface RestoreCategoryInput extends UpdateCategoryInput {
  position?: number;
}

/**
 * A rollover change applies from the current month on. Before the category row changes, the
 * months that already happened are pinned to the mode they ran under: every month from the
 * old chain start up to the month before the current one (or before a later new start month)
 * that has no per-month override gets `month_plan.rollover_mode = <old mode>`, audited in the
 * caller's batch. The engine honours those pins whatever the category setting becomes, so
 * closed months keep their carried-in, committed and left-to-spend figures and the current
 * month keeps what it was handed. Asking for an EARLIER start month is a request to
 * recompute history, so nothing is pinned then.
 */
async function pinPastRollover(
  tx: DbOrTx,
  categoryId: string,
  old: { mode: RolloverMode; fromMonth: MonthKey | null },
  next: { mode: RolloverMode; fromMonth: MonthKey | null },
  planStartMonth: MonthKey,
  ctx: AuditContext & { today: IsoDate },
): Promise<void> {
  if (old.mode === "none") return;
  const currentMonth = monthKey(ctx.today);
  const oldChainStart = maxMonth(planStartMonth, old.fromMonth ?? planStartMonth);
  const newChainStart = next.mode === "none" || next.fromMonth === null ? null : maxMonth(planStartMonth, next.fromMonth);
  if (newChainStart !== null && newChainStart < oldChainStart) return;
  const until = newChainStart !== null && newChainStart > oldChainStart ? minMonth(newChainStart, currentMonth) : currentMonth;
  const last = addMonths(until, -1);
  if (oldChainStart > last) return;
  const pinned = await tx
    .select({ month: monthPlan.month })
    .from(monthPlan)
    .where(and(eq(monthPlan.categoryId, categoryId), gte(monthPlan.month, oldChainStart), lte(monthPlan.month, last), isNotNull(monthPlan.rolloverMode)));
  const has = new Set(pinned.map((r) => r.month));
  const edits = monthRange(oldChainStart, last)
    .filter((month) => !has.has(month))
    .map((month) => ({ month, categoryId, rolloverMode: old.mode }));
  await applyPlanCellEdits(tx, edits, ctx);
}

/**
 * Patch a category. Rules (docs/phase-2-plan.md §1, §9): a goal's category must
 * stay in savings (400 `goal_category`); a bucket change clears a group of another
 * bucket and forces rollover off for income; income never rolls over (400
 * `income_no_rollover`); enabling a carrying mode without a start month uses the
 * month of `today`; mode none clears the start month; a rollover change never rewrites
 * the months that already happened (`pinPastRollover`).
 */
export async function updateCategory(db: Db, id: string, patch: UpdateCategoryInput, ctx: AuditContext & { today: IsoDate }): Promise<CategoryRow> {
  await db.transaction((tx) => patchCategory(tx, id, patch, ctx));
  return (await getCategory(db, id))!;
}

/**
 * `updateCategory` inside the caller's transaction. `exact` (an undo) keeps the given position and a
 * carrying mode's empty start month (the plan's start) instead of choosing new ones.
 */
export async function patchCategory(tx: DbOrTx, id: string, patch: RestoreCategoryInput, ctx: AuditContext & { today: IsoDate }, opts: { exact?: boolean } = {}): Promise<void> {
  if (patch.rolloverFromMonth !== undefined && patch.rolloverFromMonth !== null && !isMonthKey(patch.rolloverFromMonth)) {
    throw new PlanError(400, "validation", "rolloverFromMonth must be YYYY-MM");
  }
  const [existing] = await tx.select().from(category).where(eq(category.id, id));
  if (!existing) throw new PlanError(404, "not_found", "Category not found");
  const [goal] = await tx.select({ id: savingsGoal.id }).from(savingsGoal).where(eq(savingsGoal.categoryId, id));

  const set: Partial<typeof category.$inferInsert> = {};
  const bucket = patch.bucket ?? existing.bucket;
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw new PlanError(400, "validation", "Name is required");
    set.name = name;
  }
  if (patch.hidden !== undefined) set.hidden = patch.hidden;

  if (patch.bucket !== undefined && patch.bucket !== existing.bucket) {
    if (goal && patch.bucket !== "savings") throw new PlanError(400, "goal_category", "A goal's category must stay in the savings bucket");
    set.bucket = patch.bucket;
  }

  let groupId = existing.groupId;
  if (patch.groupId !== undefined) {
    groupId = patch.groupId;
  } else if (groupId !== null && set.bucket !== undefined) {
    // Bucket moved: drop a group of the old bucket.
    const [group] = await tx.select().from(categoryGroup).where(eq(categoryGroup.id, groupId));
    if (!group || group.bucket !== bucket) groupId = null;
  }
  if (groupId !== null && (patch.groupId !== undefined || set.bucket !== undefined)) {
    const group = await requireGroup(tx, groupId);
    if (group.bucket !== bucket) throw new PlanError(400, "bucket_mismatch", "Category bucket does not match group");
  }
  if (groupId !== existing.groupId || set.bucket !== undefined) {
    set.groupId = groupId;
    set.position = await nextPosition(tx, bucket, groupId);
  }
  if (opts.exact && patch.position !== undefined) set.position = patch.position;

  // Rollover.
  let rolloverMode = patch.rolloverMode ?? existing.rolloverMode;
  let rolloverFromMonth = patch.rolloverFromMonth !== undefined ? patch.rolloverFromMonth : existing.rolloverFromMonth;
  if (bucket === "income") {
    if (patch.rolloverMode !== undefined && patch.rolloverMode !== "none") throw new PlanError(400, "income_no_rollover", "Income categories cannot roll over");
    rolloverMode = "none";
    rolloverFromMonth = null;
  } else if (rolloverMode === "none") {
    rolloverFromMonth = null;
  } else if (rolloverFromMonth === null && !opts.exact) {
    rolloverFromMonth = monthKey(ctx.today);
  }
  // Only a start month being chosen is checked: one from before the plan's start moved later stands (the
  // engine clamps it), and refuses neither another edit of the category nor an undo.
  if (rolloverFromMonth !== null && rolloverFromMonth !== existing.rolloverFromMonth && !opts.exact) {
    const setting = await getHouseholdSetting(tx, ctx.today);
    if (rolloverFromMonth < setting.planStartMonth) throw new PlanError(400, "before_plan_start", `rolloverFromMonth is before the plan start month ${setting.planStartMonth}`);
  }
  if (rolloverMode !== existing.rolloverMode) set.rolloverMode = rolloverMode;
  if (rolloverFromMonth !== existing.rolloverFromMonth) set.rolloverFromMonth = rolloverFromMonth;
  // Income months never carry and take no overrides, so a move into or out of income pins nothing.
  if ((set.rolloverMode !== undefined || set.rolloverFromMonth !== undefined) && existing.bucket !== "income" && bucket !== "income") {
    const setting = await getHouseholdSetting(tx, ctx.today);
    await pinPastRollover(tx, id, { mode: existing.rolloverMode, fromMonth: existing.rolloverFromMonth }, { mode: rolloverMode, fromMonth: rolloverFromMonth }, setting.planStartMonth, ctx);
  }

  if (Object.keys(set).length === 0) return;
  const [after] = await tx.update(category).set(set).where(eq(category.id, id)).returning();
  await writeAudit(tx, { ...ctx, entity: "category", entityId: id, action: "update", before: categoryAuditJson(existing), after: categoryAuditJson(after!) });
}

/** Put a deleted category back under its own id, and as the default of the payees that lost it with it (an undo). 409 when its name is taken or its group is gone. */
export async function restoreCategory(tx: DbOrTx, row: Omit<StoredCategory, "createdAt">, defaultForPayeeIds: readonly string[], ctx: AuditContext): Promise<void> {
  await assertCategoryNameFree(tx, row.name, row.id);
  if (row.groupId !== null) {
    const [group] = await tx.select().from(categoryGroup).where(eq(categoryGroup.id, row.groupId));
    if (!group || group.bucket !== row.bucket) throw new PlanError(409, "conflict", `The group "${row.name}" was in no longer exists; undo the group's deletion first`);
  }
  const [after] = await tx.insert(category).values(row).returning();
  if (defaultForPayeeIds.length > 0) await tx.update(payee).set({ defaultCategoryId: row.id }).where(and(inArray(payee.id, [...defaultForPayeeIds]), isNull(payee.defaultCategoryId)));
  await writeAudit(tx, { ...ctx, entity: "category", entityId: row.id, action: "create", before: null, after: categoryAuditJson(after!) });
}

export async function assertCategoryNameFree(tx: DbOrTx, name: string, exceptId: string): Promise<void> {
  const [taken] = await tx.select({ id: category.id }).from(category).where(eq(category.name, name));
  if (taken && taken.id !== exceptId) throw new PlanError(409, "conflict", `Another category is named "${name}" now`);
}

/** Delete an unused category and its plan cells (each audited in the same batch, so the delete can be undone whole). 409 `in_use` when any transaction, split, recurring item, goal or rule references it. */
export async function deleteCategory(db: Db, id: string, ctx: AuditContext): Promise<void> {
  await db.transaction((tx) => removeCategory(tx, id, ctx));
}

/** `deleteCategory` inside the caller's transaction. */
export async function removeCategory(tx: DbOrTx, id: string, ctx: AuditContext): Promise<void> {
  const [existing] = await tx.select().from(category).where(eq(category.id, id));
  if (!existing) throw new PlanError(404, "not_found", "Category not found");
  const countWhere = async (table: typeof transaction | typeof split | typeof recurring | typeof savingsGoal) => {
    const [row] = await tx.select({ n: count() }).from(table).where(eq(table.categoryId, id));
    return row?.n ?? 0;
  };
  const refs = {
    transactions: await countWhere(transaction),
    splits: await countWhere(split),
    recurring: await countWhere(recurring),
    goals: await countWhere(savingsGoal),
  };
  const reasons: string[] = [];
  if (refs.transactions > 0) reasons.push(`${refs.transactions} transaction(s)`);
  if (refs.splits > 0) reasons.push(`${refs.splits} split(s)`);
  if (refs.recurring > 0) reasons.push(`${refs.recurring} recurring item(s)`);
  if (refs.goals > 0) reasons.push("a goal");
  // Audit a6-text-rules-accounts-02: a rule that sets the category would make every import with a matching row fail.
  const rules = await tx
    .select({ name: rule.name })
    .from(rule)
    .where(sql`${rule.actions} ->> 'setCategoryId' = ${id}`)
    .orderBy(asc(rule.position), asc(rule.id));
  if (rules.length > 0) {
    const names = rules.slice(0, 3).map((r) => r.name || "unnamed");
    reasons.push(`${rules.length} rule(s) (${names.join(", ")}${rules.length > 3 ? ", …" : ""})`);
  }
  if (reasons.length > 0) throw new PlanError(409, "in_use", `Category is in use by ${reasons.join(", ")}; hide it instead`);
  const cells = await tx.delete(monthPlan).where(eq(monthPlan.categoryId, id)).returning();
  for (const c of cells) await writeAudit(tx, { userId: ctx.userId, batchId: ctx.batchId, entity: "month_plan", entityId: `${c.month}:${id}`, action: "delete", before: planCellAuditJson(c), after: null });
  // What else points at it is recorded too: the setting in its own entry, the payees' defaults in the category's.
  const [setting] = await tx.select({ income: householdSetting.investmentIncomeCategoryId }).from(householdSetting).where(eq(householdSetting.id, 1));
  if (setting?.income === id) await patchHouseholdSetting(tx, { investmentIncomeCategoryId: null }, ctx);
  const payees = await tx.update(payee).set({ defaultCategoryId: null }).where(eq(payee.defaultCategoryId, id)).returning({ id: payee.id });
  await tx.delete(category).where(eq(category.id, id));
  await writeAudit(tx, { ...ctx, entity: "category", entityId: id, action: "delete", before: { ...categoryAuditJson(existing), defaultForPayeeIds: payees.map((p) => p.id).sort() }, after: null });
}

export interface ReorderCategoriesInput {
  /** Target group, or null for the bucket's ungrouped rows. */
  groupId: string | null;
  ids: readonly string[];
}

/**
 * Move the listed categories into `groupId` (or ungrouped) with positions 1..n in
 * the given order; the group's other members keep their relative order after
 * them. Unknown ids are ignored; a category of another bucket is a 400.
 */
export async function reorderCategories(db: Db, input: ReorderCategoriesInput, ctx: AuditContext): Promise<CategoryRow[]> {
  await db.transaction(async (tx) => {
    const ids = [...new Set(input.ids)];
    const listed = ids.length === 0 ? [] : await tx.select().from(category).where(inArray(category.id, ids));
    const byId = new Map(listed.map((c) => [c.id, c]));
    const ordered = ids.map((id) => byId.get(id)).filter((c): c is StoredCategory => c !== undefined);
    if (ordered.length === 0) return;

    const group = input.groupId === null ? null : await requireGroup(tx, input.groupId);
    if (group) {
      for (const c of ordered) if (c.bucket !== group.bucket) throw new PlanError(400, "bucket_mismatch", "Category bucket does not match group");
    }

    // Ungrouped rows are positioned per bucket; a group has exactly one bucket.
    const buckets = group ? [group.bucket] : [...new Set(ordered.map((c) => c.bucket))];
    for (const bucket of buckets) {
      const head = ordered.filter((c) => c.bucket === bucket);
      const headIds = new Set(head.map((c) => c.id));
      const members = await tx
        .select()
        .from(category)
        .where(and(eq(category.bucket, bucket), group ? eq(category.groupId, group.id) : isNull(category.groupId)))
        .orderBy(asc(category.position), asc(category.name), asc(category.id));
      const tail = members.filter((c) => !headIds.has(c.id));
      let position = 0;
      for (const c of [...head, ...tail]) {
        position++;
        const groupId = group ? group.id : null;
        if (c.position === position && c.groupId === groupId) continue;
        const [after] = await tx.update(category).set({ position, groupId }).where(eq(category.id, c.id)).returning();
        await writeAudit(tx, { ...ctx, entity: "category", entityId: c.id, action: "update", before: categoryAuditJson(c), after: categoryAuditJson(after!) });
      }
    }
  });
  return listCategories(db);
}
