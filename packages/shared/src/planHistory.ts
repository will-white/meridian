import type { AuditEntity } from "./enums.js";

/**
 * Undo for the plan's edit history (spec, Security: "edits to plans … keep history, so changes can
 * be reviewed and reverted"; Phase 2 plan decision 11 and audit decision A30). Pure: what one audit
 * batch changed, net, per entity. `undoBatch` in packages/db puts it back in one transaction behind
 * `POST /api/audit/undo`.
 */

/** The entities the Plan page's history lists: plan cells, categories, groups, goals, recurring items, settings. */
export const PLAN_HISTORY_ENTITIES = ["month_plan", "category", "category_group", "savings_goal", "recurring", "household_setting"] as const satisfies readonly AuditEntity[];
export type PlanHistoryEntity = (typeof PLAN_HISTORY_ENTITIES)[number];

/** The fields of an audit entry an undo reads (`AuditEntryView` satisfies it). */
export interface UndoableEntry {
  id: string;
  at: string;
  batchId: string;
  entity: AuditEntity;
  entityId: string;
  action: "create" | "update" | "delete";
  before?: unknown;
  after?: unknown;
}

/** `2026-11:<uuid>` → its month and category; null for anything else. */
export function parseCellEntityId(entityId: string): { month: string; categoryId: string } | null {
  const m = /^(\d{4}-(?:0[1-9]|1[0-2])):([0-9a-f-]{36})$/i.exec(entityId);
  return m ? { month: m[1]!, categoryId: m[2]! } : null;
}

export type AuditState = Record<string, unknown>;

const isRecord = (v: unknown): v is AuditState => typeof v === "object" && v !== null && !Array.isArray(v);

/** Oldest first: by time, then the reverse of the API's newest-first order for entries of the same instant. */
function oldestFirst<T extends UndoableEntry>(entries: readonly T[]): T[] {
  return entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.at < b.e.at ? -1 : a.e.at > b.e.at ? 1 : b.i - a.i))
    .map(({ e }) => e);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The fields whose value differs between `before` and `after`, in `after`'s key order. */
export function changedFields(before: unknown, after: unknown): string[] {
  if (!isRecord(before) || !isRecord(after)) return [];
  const keys = [...new Set([...Object.keys(after), ...Object.keys(before)])];
  return keys.filter((k) => k !== "id" && !same(before[k], after[k]));
}

/** What one batch did to one entity, from its first `before` to its last `after`. */
export interface NetChange {
  entity: AuditEntity;
  entityId: string;
  /** null = the batch created it. */
  before: AuditState | null;
  /** null = the batch deleted it. */
  after: AuditState | null;
  /** The fields to put back when both exist. */
  fields: string[];
}

/**
 * The net change per entity, the entity changed last first: undoing in that order takes a goal away
 * before the category made for it, and puts a group back before the categories that were in it. An
 * entity the batch left as it found it is not listed.
 */
export function netChanges(entries: readonly UndoableEntry[]): NetChange[] {
  const byKey = new Map<string, NetChange>();
  for (const e of oldestFirst(entries)) {
    const key = `${e.entity}:${e.entityId}`;
    const known = byKey.get(key);
    const after = isRecord(e.after) ? e.after : null;
    // Re-inserted, so the map's order is that of each entity's latest change.
    byKey.delete(key);
    byKey.set(key, { entity: e.entity, entityId: e.entityId, before: known ? known.before : isRecord(e.before) ? e.before : null, after, fields: [] });
  }
  return [...byKey.values()]
    .reverse()
    .map((c) => ({ ...c, fields: changedFields(c.before, c.after) }))
    .filter((c) => (c.before === null) !== (c.after === null) || c.fields.length > 0);
}

/**
 * Where an entity stands against a change to undo: `applied` (as the batch left it), `undone` (as it
 * was before the batch already) or `changed` (something else changed the same values since). For an
 * updated entity only the fields the batch changed count. A created entity's order does not count:
 * a later reorder is no reason to keep it.
 */
export function changeStanding(change: Pick<NetChange, "before" | "after" | "fields">, current: AuditState | null): "applied" | "undone" | "changed" {
  const { before, after, fields } = change;
  if (before !== null && after !== null) {
    if (current === null) return "changed";
    if (fields.every((k) => same(current[k], after[k]))) return "applied";
    return fields.every((k) => same(current[k], before[k])) ? "undone" : "changed";
  }
  if (after === null) return current === null ? "applied" : "undone";
  if (current === null) return "undone";
  return Object.keys(after).every((k) => k === "position" || same(current[k], after[k])) ? "applied" : "changed";
}
