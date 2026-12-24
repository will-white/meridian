import { useMemo, useRef, useState } from "react";
import { deflateYearTable, type StrategyConfig, type YearTable as YearTableData } from "@meridian/shared";
import { bucketLabel, BUCKETS } from "../../lib/retirementFormat.js";
import { yearTableFileName } from "../../lib/retirementScenario.js";
import { YEAR_GROUPS, yearTableColumns, yearTableCsv, yearTableView, NOT_MODELLED_TEXT, type ChargesModelled, type YearGroupId, type YearTableRequest } from "../../lib/retirementTable.js";
import { EChart, useChartTheme } from "../charts/EChart.js";
import { seriesColor } from "../charts/chartOptions.js";
import { yearAreaOption } from "../charts/retirementOptions.js";
import { Badge, Card } from "../ui.js";
import { Seg } from "./Seg.js";
import { YearDrawer } from "./YearDrawer.js";

const SHOWN = [
  ["table", "Table"],
  ["balances", "Balances"],
  ["withdrawals", "Withdrawals"],
] as const;

export interface YearTableProps {
  table: YearTableData;
  scenario: string;
  percentile: number;
  dollars: "today" | "nominal";
  people: readonly string[] | undefined;
  strategy: StrategyConfig | undefined;
  /** Which charges the run computed (`SimSummary.charges`). */
  modelled?: ChargesModelled;
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The selected path year by year (§5.5 item 6): groups that open in place, the year's detail, the CSV. */
export function YearTable({ table, scenario, percentile, dollars, people, strategy, modelled }: YearTableProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<YearGroupId>>(new Set());
  const [shown, setShown] = useState<"table" | "balances" | "withdrawals">("table");
  const [year, setYear] = useState<number | null>(null);
  const theme = useChartTheme();
  const body = useRef<HTMLTableSectionElement>(null);
  /** The detail closes on the year it last showed: the row is chosen by a click anywhere, and the arrows move on. */
  const close = () => {
    const last = year;
    setYear(null);
    setTimeout(() => body.current?.querySelector<HTMLElement>(`button[data-year="${last}"]`)?.focus(), 0);
  };
  const options = { dollars, ...(people === undefined ? {} : { people }), ...(strategy === undefined ? {} : { strategy }), ...(modelled === undefined ? {} : { modelled }) };
  const view = yearTableView(table, { ...options, expanded } satisfies YearTableRequest);
  const inUnit = useMemo(() => (dollars === "today" ? deflateYearTable(table) : table), [table, dollars]);
  const open = year === null ? -1 : inUnit.rows.findIndex((r) => r.year === year);
  const groups = YEAR_GROUPS.map((g) => ({ ...g, columns: view.columns.filter((c) => c.group === g.id) }));
  const canOpen = new Set(yearTableColumns(table, people).flatMap((c) => (c.detail ? [c.group] : [])));
  const toggle = (id: YearGroupId) => {
    const next = new Set(expanded);
    if (!next.delete(id)) next.add(id);
    setExpanded(next);
  };
  const allOpen = expanded.size === canOpen.size;
  return (
    <Card
      title="Year by year"
      actions={
        <div className="row wrap">
          <Seg label="Show this path as" options={SHOWN} value={shown} onChange={setShown} />
          {shown === "table" && (
            <button type="button" className="secondary" onClick={() => setExpanded(allOpen ? new Set() : canOpen)}>
              {allOpen ? "Collapse all" : "Expand all"}
            </button>
          )}
          <button type="button" className="secondary" onClick={() => download(yearTableFileName(scenario, percentile, dollars), yearTableCsv(table, options))}>
            Export CSV
          </button>
        </div>
      }
    >
      {shown === "table" ? (
        <>
          <p className="muted small">
            {dollars === "today" ? "Today's dollars." : "Nominal dollars."} Choose a year for its cash and tax. Spending is not modelled before the first retirement.
          </p>
          <div className="scroll ret-tall">
            <table className="table small ret-table ret-years">
              <thead>
                <tr>
                  {groups.map((g) => (
                    <th key={g.id} colSpan={g.columns.length + (g.id === "year" ? 1 : 0)} scope="colgroup" className={g.id === "year" ? "ret-years-first" : ""}>
                      {canOpen.has(g.id) ? (
                        <button type="button" className="link" aria-expanded={expanded.has(g.id)} onClick={() => toggle(g.id)}>
                          {g.label} {expanded.has(g.id) ? "−" : "+"}
                        </button>
                      ) : (
                        g.label
                      )}
                    </th>
                  ))}
                </tr>
                <tr>
                  {groups.flatMap((g) => [
                    ...g.columns.map((c) => (
                      <th key={c.id} scope="col" className={c.id === "year" ? "ret-years-first" : c.kind === "text" ? "" : "num"}>
                        {c.label}
                      </th>
                    )),
                    ...(g.id === "year"
                      ? [
                          <th key="events" scope="col">
                            Events
                          </th>,
                        ]
                      : []),
                  ])}
                </tr>
              </thead>
              <tbody ref={body}>
                {view.rows.map((r) => (
                  <tr key={r.year} className={r.tone === undefined ? "" : `ret-year-${r.tone}`} onClick={() => setYear(r.year)}>
                    {groups.flatMap((g) => [
                      ...g.columns.map((c) => {
                        const text = r.cells[view.columns.indexOf(c)];
                        return c.id === "year" ? (
                          <th key={c.id} scope="row" className="ret-years-first">
                            <button type="button" className="link" data-year={r.year} aria-label={`${r.year}: cash and tax`}>
                              {text}
                            </button>
                          </th>
                        ) : (
                          <td key={c.id} className={c.kind === "text" ? "nowrap" : text === NOT_MODELLED_TEXT ? "num muted" : "num"}>
                            {text}
                          </td>
                        );
                      }),
                      ...(g.id === "year"
                        ? [
                            <td key="events" className="nowrap">
                              {r.flag && <Badge tone="bad">{r.flag}</Badge>}
                              {r.tone === "warn" && <Badge tone="warn">below plan</Badge>}
                              {r.events.map((e) => (
                                <Badge key={e}>{e}</Badge>
                              ))}
                            </td>,
                          ]
                        : []),
                    ])}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <PathAreas table={table} dollars={dollars} measure={shown} theme={theme} />
      )}
      {open >= 0 && (
        <YearDrawer
          row={inUnit.rows[open]!}
          accounts={table.accounts}
          people={people}
          dollars={dollars}
          modelled={modelled}
          hasPrevious={open > 0}
          hasNext={open < inUnit.rows.length - 1}
          onStep={(by) => setYear(inUnit.rows[open + by]!.year)}
          onClose={close}
        />
      )}
    </Card>
  );
}

function PathAreas({ table, dollars, measure, theme }: { table: YearTableData; dollars: "today" | "nominal"; measure: "balances" | "withdrawals"; theme: ReturnType<typeof useChartTheme> }) {
  const option = useMemo(() => yearAreaOption({ table, measure, dollars, theme }), [table, measure, dollars, theme]);
  const buckets = BUCKETS.filter((b) => table.rows.some((r) => (measure === "balances" ? r.ending : r.withdrawals).byBucket[b] !== "0"));
  const what = measure === "balances" ? "Ending balance by account type" : "Withdrawals by account type";
  return (
    <>
      <p className="muted small">
        {what}, {dollars === "today" ? "today's dollars" : "nominal dollars"}.
      </p>
      <EChart option={option} height={300} label={`${what} on this path. The table lists the figures.`} />
      <ul className="ret-legend small">
        {buckets.map((b, i) => (
          <li key={b}>
            <span className="ret-swatch" style={{ background: seriesColor(i, theme) }} aria-hidden="true" /> {bucketLabel(b)}
          </li>
        ))}
      </ul>
    </>
  );
}
