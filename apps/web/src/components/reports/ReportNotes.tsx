import type { ReportMeta } from "@meridian/shared";
import { rangeText } from "../../lib/reports.js";

/** What a reader must know before comparing a report with another page. `ledger`: the figures come from the plan's actuals. */
export function ReportNotes({ meta, ledger = true }: { meta: ReportMeta; ledger?: boolean }) {
  return (
    <div className="report-notes muted small">
      <p>
        {rangeText(meta)}
        {meta.accounts.length > 0 && ` · ${meta.accounts.map((a) => a.name).join(", ")}`}
        {meta.tags.length > 0 && ` · any of ${meta.tags.map((t) => `#${t.name}`).join(", ")}`}
      </p>
      {ledger && meta.filtered && <p>Filtered: figures differ from the plan page.</p>}
      {ledger && meta.offBudgetSelected && <p>An account you selected is off budget. As in the plan, its rows do not count here, except those in the investment income category, so its figures are usually empty.</p>}
    </div>
  );
}

/** The headline figures of a report. */
export function Stats({ items }: { items: ReadonlyArray<{ label: string; value: string; note?: string }> }) {
  return (
    <div className="report-stats">
      {items.map((s) => (
        <div key={s.label}>
          <span className="muted small">{s.label}</span>
          <strong>{s.value}</strong>
          {s.note !== undefined && <span className="muted small">{s.note}</span>}
        </div>
      ))}
    </div>
  );
}
