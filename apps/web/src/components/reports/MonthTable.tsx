import { monthLabel } from "../../lib/plan.js";
import { money } from "../../lib/format.js";

/** The figures of a chart by month, under it: every chart has its table (docs/phase-6-plan.md, R4). */
export function MonthTable({ label, months, cents }: { label: string; months: readonly string[]; cents: readonly string[] }) {
  return (
    <details className="report-months">
      <summary>{label} by month, in figures</summary>
      <div className="scroll">
        <table className="table small report-table">
          <thead>
            <tr>
              <th>Month</th>
              <th className="num">{label}</th>
            </tr>
          </thead>
          <tbody>
            {months.map((month, i) => (
              <tr key={month}>
                <td className="nowrap">{monthLabel(month)}</td>
                <td className="num nowrap">{money(cents[i] ?? "0")}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              <td className="num nowrap">{money(cents.reduce((sum, c) => sum + BigInt(c), 0n).toString())}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </details>
  );
}
