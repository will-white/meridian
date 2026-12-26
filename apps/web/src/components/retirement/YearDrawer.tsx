import type { YearRow, YearTableAccount } from "@meridian/shared";
import { money } from "../../lib/format.js";
import { ageLabel, agePhrase, percentText } from "../../lib/retirementFormat.js";
import { yearDrawer, type ChargesModelled, type DrawerFact, type DrawerLine } from "../../lib/retirementTable.js";
import { useModal } from "./useModal.js";

function Lines({ caption, lines, total }: { caption: string; lines: readonly DrawerLine[]; total?: { label: string; cents: string } }) {
  return (
    <table className="table small ret-lines">
      <caption className="ret-caption">{caption}</caption>
      <tbody>
        {lines.map((l, i) => (
          <tr key={i}>
            <td className={l.indent ? "ret-indent" : ""}>
              {l.label}
              {l.detail && <span className="muted"> ({l.detail})</span>}
            </td>
            <td className="num">{money(l.cents)}</td>
          </tr>
        ))}
        {lines.length === 0 && (
          <tr>
            <td className="muted" colSpan={2}>
              Nothing
            </td>
          </tr>
        )}
      </tbody>
      {total && (
        <tfoot>
          <tr className="ret-row-strong">
            <td>{total.label}</td>
            <td className="num">{money(total.cents)}</td>
          </tr>
        </tfoot>
      )}
    </table>
  );
}

function Facts({ caption, facts }: { caption: string; facts: readonly DrawerFact[] }) {
  if (facts.length === 0) return null;
  return (
    <table className="table small ret-lines">
      <caption className="ret-caption">{caption}</caption>
      <tbody>
        {facts.map((f) => (
          <tr key={f.label}>
            <td>
              {f.label}
              {f.detail && <span className="muted"> ({f.detail})</span>}
            </td>
            <td className="num">{f.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface YearDetailProps {
  row: YearRow;
  accounts: readonly YearTableAccount[];
  people: readonly string[] | undefined;
  dollars: "today" | "nominal";
  /** Which charges the run computed (`SimSummary.charges`). */
  modelled?: ChargesModelled;
}

/** One year's cash and tax, each list adding up to the row (§5.5 item 7); `row` is in the unit shown. */
export function YearDetail({ row, accounts, people, dollars, modelled }: YearDetailProps) {
  const { cash, tax, charges } = yearDrawer(row, accounts, people, { dollars, modelled });
  return (
    <>
      <p className="muted small">
        {agePhrase(ageLabel(row.ages, row.alive))} · {row.filingStatus === "single" ? "filing single" : "married filing jointly"} · {dollars === "today" ? "today's dollars" : "nominal dollars"}
      </p>
      <h3>Where the money came from and went</h3>
      <Lines caption="Came from" lines={cash.sources} total={{ label: "Total", cents: cash.sourcesTotal }} />
      <Lines caption="Went to" lines={cash.uses} total={{ label: "Total", cents: cash.usesTotal }} />
      {cash.note && <p className="muted small">{cash.note}</p>}
      <h3>What you were taxed on</h3>
      <Lines caption="Income" lines={tax.income} total={{ label: "Total", cents: tax.incomeTotal }} />
      <Lines caption="Taxable income" lines={tax.computation} />
      <Lines caption="Tax" lines={tax.taxes} total={{ label: "Federal tax", cents: tax.totalCents }} />
      <p className="small">
        {tax.effectiveRateBp !== undefined && <>{percentText(tax.effectiveRateBp)} of adjusted gross income. </>}
        Top bracket {percentText(tax.bracketRateBp)}.
      </p>
      {tax.payroll.cents !== "0" && (
        <p className="small">
          {tax.payroll.label}: {money(tax.payroll.cents)}
        </p>
      )}
      {charges && (
        <>
          <h3>State tax and charges</h3>
          <Lines caption="Paid" lines={charges.lines} total={{ label: "Total", cents: charges.totalCents }} />
          <Facts caption="Medicare surcharges (IRMAA)" facts={charges.irmaa} />
          <Facts caption="Marketplace cover" facts={charges.marketplace} />
          {charges.state && <Lines caption={`State taxable income (${charges.state.code})`} lines={charges.state.lines} />}
        </>
      )}
      {tax.footnote && <p className="muted small">{tax.footnote}</p>}
    </>
  );
}

/** The year's detail in a panel beside the table; Escape and Close leave it, the arrows step through the years. */
export function YearDrawer({ row, onStep, hasPrevious, hasNext, onClose, ...rest }: YearDetailProps & { onStep: (by: 1 | -1) => void; hasPrevious: boolean; hasNext: boolean; onClose: () => void }) {
  const ref = useModal();
  return (
    <dialog
      ref={ref}
      className="ret-dialog ret-drawer"
      aria-labelledby="ret-drawer-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="ret-drawer-body">
        <div className="row space ret-drawer-head">
          <h2 id="ret-drawer-title">{row.year}</h2>
          <div className="row">
            <button type="button" className="secondary" disabled={!hasPrevious} onClick={() => onStep(-1)} aria-label="Previous year">
              ←
            </button>
            <button type="button" className="secondary" disabled={!hasNext} onClick={() => onStep(1)} aria-label="Next year">
              →
            </button>
            <button type="button" className="secondary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        <YearDetail row={row} {...rest} />
      </div>
    </dialog>
  );
}
