import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { Bucket, TransactionList, TransactionView } from "@meridian/shared";
import { api, query } from "../../lib/api.js";
import { money, shortDate } from "../../lib/format.js";
import { drillDownQuery, type DrillTarget } from "../../lib/plan.js";
import { TRANSACTION_DRAG_TYPE, canDragToRecategorize } from "../../lib/recategorize.js";
import { amountInCategory, amountOfLines } from "../../lib/splits.js";
import { Badge, Empty, ErrorText } from "../ui.js";

/** At most this many rows in the panel; the register link shows the rest. */
const PANEL_LIMIT = 100;

/** Phase 6: the rows behind a report's figure: the register query, and which lines of a split row the figure counts. */
export interface ReportDrill {
  kind: "report";
  params: Record<string, string | boolean>;
  counts: (categoryId: string | null) => boolean;
  /** `outflow`: the figure counts money out, and money moved into a goal, as positive. `signed`: as the register does. */
  direction: "outflow" | "signed";
}

/** What the listed rows add up to, in the direction of the report's figure. */
export function drillTotal(target: ReportDrill, items: readonly TransactionView[]): bigint {
  return items.reduce((sum, t) => sum + (target.direction === "signed" || t.isTransfer ? drillAmount(target, t) : -drillAmount(target, t)), 0n);
}

const queryOf = (target: DrillTarget | ReportDrill): Record<string, string | boolean> => (target.kind === "report" ? target.params : drillDownQuery(target));

/** What a listed row adds to the figure behind it. A transfer counts whole. */
export function drillAmount(target: DrillTarget | ReportDrill, t: TransactionView): bigint {
  if (t.isTransfer || t.splits.length === 0) return BigInt(t.amountCents);
  if (target.kind === "report") return amountOfLines(t, target.counts);
  return target.kind === "category" ? amountInCategory(t, target.row.categoryId) : amountOfLines(t, (c) => c === null);
}

/** Under ['transactions'], so a recategorization (which invalidates that key) refreshes the panel. */
export function drillQueryKey(target: DrillTarget | ReportDrill): readonly unknown[] {
  return ["transactions", "drill", queryOf(target)];
}

export interface DrillCategory {
  id: string;
  name: string;
  bucket: Bucket;
}

interface Props {
  target: DrillTarget | ReportDrill;
  /** "Groceries · Nov 2026" or "Uncategorized · Nov 2026". */
  title: string;
  /** The categories a row can move to (the grid's visible category rows). */
  categories: DrillCategory[];
  canEdit: boolean;
  /** Not needed without `canEdit`. */
  onRecategorize?: (t: TransactionView, categoryId: string) => void;
  onClose: () => void;
}

/**
 * The transactions behind a plan cell's actual (or a month's uncategorized ones), shown under the
 * grid on the Plan page. A row can be dragged onto any category row of the grid, or moved with its
 * select (the keyboard's way); either sends the register's PATCH and offers its rule prompt.
 */
export function DrillPanel({ target, title, categories, canEdit, onRecategorize, onClose }: Props) {
  const params = queryOf(target);
  const list = useQuery({
    queryKey: drillQueryKey(target),
    queryFn: () => api<TransactionList>(`/transactions${query({ ...params, limit: PANEL_LIMIT })}`),
  });
  const items = list.data?.items ?? [];
  const registerUrl = `/transactions${query(params)}`;

  return (
    <section className="plan-drill card" aria-label={`Transactions: ${title}`}>
      <div className="row space wrap plan-drill-head">
        <strong>{title}</strong>
        <span className="row">
          <Link to={registerUrl}>Open in the register</Link>
          <button type="button" className="secondary" onClick={onClose}>
            Close
          </button>
        </span>
      </div>
      {canEdit && <p className="muted small">Drag a row onto a category in the grid above to move it there, or pick the category in its row.</p>}
      <ErrorText error={list.error} />
      {list.isPending && <p className="muted">Loading…</p>}
      {/* Only a loaded list can be empty (audit b8-web-layout-13). */}
      {list.data !== undefined && items.length === 0 && <Empty>No transactions.</Empty>}
      {items.length > 0 && (
        <table className="table small plan-drill-table">
          <tbody>
            {items.map((t) => {
              const draggable = canEdit && canDragToRecategorize(t);
              const name = t.payeeName ?? t.rawDescription;
              return (
                <tr
                  key={t.id}
                  className={`${t.pending ? "pending" : ""} ${draggable ? "plan-drill-draggable" : ""}`}
                  draggable={draggable || undefined}
                  onDragStart={
                    draggable
                      ? (e) => {
                          e.dataTransfer.setData(TRANSACTION_DRAG_TYPE, t.id);
                          e.dataTransfer.effectAllowed = "move";
                        }
                      : undefined
                  }
                  title={draggable ? "Drag onto a category row to move it there" : undefined}
                >
                  <td className="nowrap">
                    {draggable && (
                      <span className="drag-handle" aria-hidden="true">
                        ⠿
                      </span>
                    )}
                    {shortDate(t.date)}
                  </td>
                  <td>
                    {name}
                    {t.pending && <Badge tone="info">pending</Badge>}
                    {t.isTransfer && <Badge tone="neutral">transfer</Badge>}
                    {t.splits.length > 0 && <Badge tone="neutral">split</Badge>}
                    <div className="muted">{t.accountName}</div>
                  </td>
                  <td>
                    {draggable ? (
                      <select aria-label={`Move ${name} to`} value={t.categoryId ?? ""} onChange={(e) => e.target.value && onRecategorize?.(t, e.target.value)}>
                        {t.categoryId === null && <option value="">— uncategorized —</option>}
                        {t.categoryId !== null && !categories.some((c) => c.id === t.categoryId) && <option value={t.categoryId}>{t.categoryName ?? "—"}</option>}
                        {categories.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="muted">{t.isTransfer ? "transfer" : t.splits.length > 0 ? "split: edit in the register" : (t.categoryName ?? "uncategorized")}</span>
                    )}
                  </td>
                  <td className={`num nowrap ${t.amountCents.startsWith("-") ? "neg" : "pos"}`}>
                    {money(drillAmount(target, t).toString())}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {target.kind === "report" && list.data && items.length > 0 && !list.data.nextCursor && (
        <p className="small num">
          {items.length} transaction{items.length === 1 ? "" : "s"}, <strong>{money(drillTotal(target, items).toString())}</strong> in all
        </p>
      )}
      {list.data?.nextCursor && (
        <p className="muted small">
          The first {PANEL_LIMIT} are shown; <Link to={registerUrl}>the register</Link> has the rest.
        </p>
      )}
    </section>
  );
}
