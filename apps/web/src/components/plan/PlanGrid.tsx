import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from "react";
import type { PlanCellEdit, PlanResponse, PlanRow, RolloverMode } from "@meridian/shared";
import { beforePlanStart, cellEdits, columnWindow, fillRightEdits, monthLabel, mountedColumns, nextCategoryIndex, rowHeight, stickyBucketIndex, type ColumnWindow, type DrillTarget, type GridWidths, type PlanCategoryRow } from "../../lib/plan.js";
import { TRANSACTION_DRAG_TYPE } from "../../lib/recategorize.js";
import { Badge } from "../ui.js";
import { CellMenu, type MenuSection } from "./CellMenu.js";
import { CategoryCell, TotalCell, type CellActions, type MonthState, type MoveDir } from "./PlanCell.js";
import { SummaryStrip } from "./SummaryStrip.js";

export interface PlanGridProps {
  plan: PlanResponse;
  /** Display-ordered rows after the hidden filter; cells align with `plan.months`. */
  rows: PlanRow[];
  compact: boolean;
  zeroBased: boolean;
  /** A write is in flight: menu actions wait, typing does not. */
  busy: boolean;
  /** The signed-in user is a viewer: every value is read-only and nothing is a drop target. */
  readOnly: boolean;
  onEdits: (edits: PlanCellEdit[]) => void;
  onPlanFromAverage: (row: PlanCategoryRow, month: string, months: 3 | 6 | 12) => void;
  onRollover: (row: PlanCategoryRow, mode: RolloverMode, fromMonth: string | null) => void;
  onDropTransaction: (transactionId: string, categoryId: string) => void;
  /** Open the drill-down panel (an actual, the cell menu, the strip's uncategorized badge). */
  onDrill: (target: DrillTarget) => void;
  /** Open one cell's edit history (the cell menu's "History of this cell"). */
  onCellHistory?: (row: PlanCategoryRow, month: string) => void;
}

interface MenuState {
  rowIndex: number;
  col: number;
  anchor: DOMRect;
  /** What opened it: the cell's "⋯" button, or its input (Ctrl+Shift+A). */
  opener: HTMLElement;
  section?: MenuSection | undefined;
}

interface FocusTarget {
  rowIndex: number;
  col: number;
}

const BUCKET_LABELS: Record<PlanRow["bucket"], string> = { income: "Income", bills: "Bills", savings: "Savings", spending: "Spending" };
const VIEWER_LOCK = "Read-only: only the household's owner can change the plan";

function rowKey(row: PlanRow): string {
  if (row.kind === "bucket") return `b:${row.bucket}`;
  if (row.kind === "group") return `g:${row.groupId}`;
  return `c:${row.categoryId}`;
}

function hasTransaction(e: DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes(TRANSACTION_DRAG_TYPE);
}

/** The name column of a row: label plus goal, rollover and hidden markers. */
function RowName({ row }: { row: PlanRow }) {
  if (row.kind === "bucket") return <strong>{BUCKET_LABELS[row.bucket]}</strong>;
  if (row.kind === "group")
    return (
      <span className="plan-group-name">
        {row.name}
        {row.hidden && <Badge tone="neutral">hidden</Badge>}
      </span>
    );
  return (
    <span className="plan-category-name" title={row.name}>
      <span className="plan-category-label">{row.name}</span>
      {row.goal && (
        <Badge tone={row.goal.progress.onTrack === false ? "warn" : "ok"}>
          goal {Math.floor(row.goal.progress.progressBp / 100)}%
        </Badge>
      )}
      {row.rolloverMode !== "none" && (
        <span className="plan-rollover-mark" title={`Rolls over (${row.rolloverMode === "all" ? "surplus and overspend" : "surplus only"}) from ${row.rolloverFromMonth ?? "the plan start"}`}>
          ↻
        </span>
      )}
      {row.hidden && <Badge tone="neutral">hidden</Badge>}
    </span>
  );
}

interface RowContentProps {
  row: PlanRow;
  rowIndex: number;
  months: readonly string[];
  /** Per month column: its state, and why its planned values are read-only (null: they are not). */
  states: readonly MonthState[];
  locks: ReadonlyArray<string | null>;
  /** The month columns to mount. */
  columns: readonly number[];
  compact: boolean;
  actions: CellActions;
}

/** A row's name and cells. Memoized: a scroll step renders the rows it mounts, not every cell in view. */
const RowContent = memo(function RowContent({ row, rowIndex, months, states, locks, columns, compact, actions }: RowContentProps) {
  return (
    <>
      <div className="plan-name" role="rowheader">
        <RowName row={row} />
      </div>
      {columns.map((col) => {
        const cell = row.cells[col];
        if (!cell) return null;
        const month = months[col] ?? "";
        const state = states[col] ?? "future";
        return row.kind === "category" ? (
          <CategoryCell key={month} row={row} cell={cell} month={month} rowIndex={rowIndex} col={col} compact={compact} state={state} lockedReason={locks[col] ?? null} actions={actions} />
        ) : (
          <TotalCell key={month} cell={cell} col={col} bucket={row.bucket} compact={compact} state={state} />
        );
      })}
    </>
  );
});

/**
 * The virtualized multi-month grid. The summary strip and the current bucket
 * header stick to the top of the scroll container; the name column sticks to
 * the left. Rows are absolutely positioned by the virtualizer and sized to their
 * content (measured), so a cell whose values wrap or carry notes is never
 * covered by the next row. In compact mode, where every cell is one line high and so no row
 * changes height, the columns out of view are not mounted either.
 */
export function PlanGrid(props: PlanGridProps) {
  const { plan, rows, compact, zeroBased, busy, readOnly, onEdits, onPlanFromAverage, onRollover, onDropTransaction, onDrill, onCellHistory } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const [stripHeight, setStripHeight] = useState(96);
  const widths = useRef<GridWidths>({ name: 0, column: 0, view: 0 });
  const [colWindow, setColWindow] = useState<ColumnWindow | null>(null);
  const [focusedCol, setFocusedCol] = useState<number | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null);
  const [dragOverCategory, setDragOverCategory] = useState<string | null>(null);
  const months = plan.months;
  const states = useMemo<MonthState[]>(() => {
    const byMonth = new Map(plan.summary.map((s) => [s.month, s.state]));
    return months.map((month) => byMonth.get(month) ?? "future");
  }, [plan.summary, months]);
  const locks = useMemo(() => {
    const startLock = `Before the plan start month (${monthLabel(plan.startMonth)}): change it in Settings`;
    return months.map((month) => (readOnly ? VIEWER_LOCK : beforePlanStart(month, plan.startMonth) ? startLock : null));
  }, [months, plan.startMonth, readOnly]);

  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const update = () => setStripHeight(el.offsetHeight);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const updateColWindow = useCallback(() => {
    const el = scrollRef.current;
    const next = el && compact ? columnWindow(el.scrollLeft, widths.current, months.length) : null;
    setColWindow((was) => (was?.first === next?.first && was?.last === next?.last ? was : next));
  }, [compact, months.length]);
  // The strip always holds every column, on the rows' own template: its cells give the widths.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const strip = stripRef.current;
    if (!el || !strip) return;
    const measure = () => {
      widths.current = { name: strip.children[0]?.getBoundingClientRect().width ?? 0, column: strip.children[1]?.getBoundingClientRect().width ?? 0, view: el.clientWidth };
      updateColWindow();
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [updateColWindow]);
  const focusTargetCol = focusTarget?.col ?? null;
  const columns = useMemo(() => mountedColumns(colWindow, months.length, [focusedCol, focusTargetCol]), [colWindow, months.length, focusedCol, focusTargetCol]);

  const [headerHeight, setHeaderHeight] = useState(() => rowHeight({ kind: "bucket" }, compact));
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => rowHeight(rows[i] ?? { kind: "category" }, compact),
    getItemKey: (i) => {
      const r = rows[i];
      return r ? rowKey(r) : i;
    },
    overscan: 4,
    scrollMargin: stripHeight,
    // The strip and the sticky bucket header cover the top of the viewport: keep focused rows below them.
    scrollPaddingStart: stripHeight + headerHeight,
  });
  // A density change resizes every row: forget the old sizes and measure the mounted rows again
  // (the rest are measured when they mount).
  useLayoutEffect(() => {
    virtualizer.measure();
    virtualizer.elementsCache.forEach((el) => virtualizer.measureElement(el));
  }, [virtualizer, compact]);

  const items = virtualizer.getVirtualItems();
  const scrollTop = virtualizer.scrollOffset ?? 0;
  const firstVisible = items.find((it) => it.end > scrollTop + stripHeight)?.index ?? items[0]?.index ?? 0;
  const stickyIndex = rows.length > 0 ? stickyBucketIndex(rows, firstVisible) : -1;
  const stickyRow = stickyIndex >= 0 ? rows[stickyIndex] : undefined;
  // The sticky header is as tall as its bucket row measures.
  const measuredHeader = virtualizer.measurementsCache[stickyIndex]?.size;
  useEffect(() => {
    if (measuredHeader !== undefined && measuredHeader !== headerHeight) setHeaderHeight(measuredHeader);
  }, [measuredHeader, headerHeight]);

  // Focus requests outlive one render: the target row may not be mounted until the virtualizer scrolls.
  useEffect(() => {
    if (!focusTarget) return;
    const el = scrollRef.current?.querySelector<HTMLInputElement>(`[data-cell="${focusTarget.rowIndex}:${focusTarget.col}"]`);
    if (el) {
      el.focus();
      el.select();
      setFocusTarget(null);
    }
  });

  const focusCell = useCallback(
    (rowIndex: number, col: number) => {
      virtualizer.scrollToIndex(rowIndex, { align: "auto" });
      setFocusTarget({ rowIndex, col });
    },
    [virtualizer],
  );

  const actions = useMemo<CellActions>(
    () => ({
      apply: (rowIndex, col, commit, fillRight) => {
        const row = rows[rowIndex];
        if (!row || row.kind !== "category") return;
        const edits = cellEdits(row, months, col, commit, { fillRight });
        if (edits.length > 0) onEdits(edits);
      },
      move: (rowIndex, col, dir: MoveDir) => {
        const last = months.length - 1;
        let target: FocusTarget | null = null;
        if (dir === "down" || dir === "up") {
          const next = nextCategoryIndex(rows, rowIndex, dir === "down" ? 1 : -1);
          if (next !== null) target = { rowIndex: next, col };
        } else if (dir === "right") {
          if (col < last) target = { rowIndex, col: col + 1 };
          else {
            const next = nextCategoryIndex(rows, rowIndex, 1);
            if (next !== null) target = { rowIndex: next, col: 0 };
          }
        } else if (col > 0) target = { rowIndex, col: col - 1 };
        else {
          const prev = nextCategoryIndex(rows, rowIndex, -1);
          if (prev !== null) target = { rowIndex: prev, col: last };
        }
        if (!target) return false;
        focusCell(target.rowIndex, target.col);
        return true;
      },
      openMenu: (rowIndex, col, anchor, section) => setMenu({ rowIndex, col, anchor: anchor.getBoundingClientRect(), opener: anchor, section }),
      drill: (rowIndex, col) => {
        const row = rows[rowIndex];
        const month = months[col];
        if (row?.kind === "category" && month !== undefined) onDrill({ kind: "category", row, month });
      },
    }),
    [rows, months, onEdits, onDrill, focusCell],
  );

  const onUncategorized = useCallback((month: string) => onDrill({ kind: "uncategorized", month }), [onDrill]);
  const onMenuClose = useCallback(
    (byKey: boolean) => {
      if (byKey) menu?.opener.focus();
      setMenu(null);
    },
    [menu],
  );
  /**
   * After an action the focus goes to the cell's "⋯" button, not to its input: an input that takes
   * the focus starts a draft from the value on screen, and would write it back over the new one.
   */
  const closeMenu = useCallback(() => {
    menu?.opener.closest(".plan-cell")?.querySelector<HTMLElement>(".plan-menu-btn")?.focus();
    setMenu(null);
  }, [menu]);
  const menuRow = menu ? rows[menu.rowIndex] : undefined;
  const menuMonth = menu ? months[menu.col] : undefined;
  const menuCell = menu && menuRow ? menuRow.cells[menu.col] : undefined;

  const onRowDragOver = (row: PlanCategoryRow) => (e: DragEvent<HTMLDivElement>) => {
    if (!hasTransaction(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dragOverCategory !== row.categoryId) setDragOverCategory(row.categoryId);
  };
  const onRowDrop = (row: PlanCategoryRow) => (e: DragEvent<HTMLDivElement>) => {
    setDragOverCategory(null);
    const id = e.dataTransfer.getData(TRANSACTION_DRAG_TYPE);
    if (!id) return;
    e.preventDefault();
    onDropTransaction(id, row.categoryId);
  };

  const renderRow = (row: PlanRow, rowIndex: number, style: CSSProperties, sticky: boolean, measured: boolean) => {
    const dropTarget = row.kind === "category" && !readOnly;
    const classes = ["plan-row", `kind-${row.kind}`, `bucket-${row.bucket}`, sticky ? "plan-sticky-bucket" : "", row.kind === "category" && dragOverCategory === row.categoryId ? "drop-over" : ""]
      .filter(Boolean)
      .join(" ");
    return (
      <div
        key={sticky ? `sticky:${rowKey(row)}` : rowKey(row)}
        ref={measured ? virtualizer.measureElement : undefined}
        data-index={measured ? rowIndex : undefined}
        className={classes}
        style={style}
        role="row"
        data-row-index={rowIndex}
        onDragOver={dropTarget ? onRowDragOver(row) : undefined}
        onDragLeave={dropTarget ? () => setDragOverCategory((c) => (c === row.categoryId ? null : c)) : undefined}
        onDrop={dropTarget ? onRowDrop(row) : undefined}
      >
        <RowContent row={row} rowIndex={rowIndex} months={months} states={states} locks={locks} columns={columns} compact={compact} actions={actions} />
      </div>
    );
  };

  return (
    <div
      ref={scrollRef}
      className={`plan-scroll ${compact ? "compact" : ""}`}
      style={{ "--plan-cols": months.length, "--plan-strip-h": `${stripHeight}px` } as CSSProperties}
      role="grid"
      aria-rowcount={rows.length}
      aria-colcount={months.length + 1}
      aria-readonly={readOnly || undefined}
      onScroll={updateColWindow}
      onFocus={(e) => {
        // The cell being typed in stays mounted when it scrolls out of view sideways.
        const cell = e.target.closest(".plan-cell")?.querySelector<HTMLElement>("[data-cell]")?.dataset["cell"];
        setFocusedCol(cell === undefined ? null : Number(cell.split(":")[1]));
      }}
      onBlur={() => setFocusedCol(null)}
    >
      <SummaryStrip
        ref={stripRef}
        summary={plan.summary}
        zeroBased={zeroBased}
        compact={compact}
        startMonth={plan.startMonth}
        onUncategorized={onUncategorized}
      />
      <div className="plan-body" style={{ height: virtualizer.getTotalSize() }}>
        {stickyRow && renderRow(stickyRow, stickyIndex, { position: "sticky", top: stripHeight, minHeight: rowHeight(stickyRow, compact) }, true, false)}
        {items.map((item) => {
          const row = rows[item.index];
          if (!row) return null;
          return renderRow(
            row,
            item.index,
            {
              position: "absolute",
              top: item.start - virtualizer.options.scrollMargin,
              left: 0,
              right: 0,
              minHeight: rowHeight(row, compact),
              visibility: item.index === stickyIndex ? "hidden" : undefined,
            },
            false,
            true,
          );
        })}
      </div>
      {menu && menuRow && menuRow.kind === "category" && menuMonth !== undefined && menuCell && (
        <CellMenu
          row={menuRow}
          cell={menuCell}
          month={menuMonth}
          currentMonth={plan.currentMonth}
          anchor={menu.anchor}
          initialSection={menu.section}
          canFillRight={menu.col < months.length - 1}
          canEdit={locks[menu.col] === null}
          canSetRollover={!readOnly}
          busy={busy}
          onClose={onMenuClose}
          onFillRight={() => {
            const edits = fillRightEdits(menuRow, months, menu.col);
            if (edits.length > 0) onEdits(edits);
            closeMenu();
          }}
          onPlanFromAverage={(n) => {
            onPlanFromAverage(menuRow, menuMonth, n);
            closeMenu();
          }}
          onClear={() => {
            actions.apply(menu.rowIndex, menu.col, { kind: "clear" }, false);
            closeMenu();
          }}
          onRollover={(mode, fromMonth) => {
            onRollover(menuRow, mode, fromMonth);
            closeMenu();
          }}
          onDrillDown={() => {
            closeMenu();
            onDrill({ kind: "category", row: menuRow, month: menuMonth });
          }}
          onHistory={
            onCellHistory
              ? () => {
                  closeMenu();
                  onCellHistory(menuRow, menuMonth);
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
