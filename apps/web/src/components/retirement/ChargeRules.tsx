import type { RetirementRulesView } from "@meridian/shared";
import { acaLimitText, acaRows, dollarsText, irmaaRows, premiumText, stateBracketRows, VERIFICATION_TEXT } from "../../lib/retirementRules.js";
import { Badge, Card } from "../ui.js";

function RulesTable({ caption, head, rows }: { caption: string; head: readonly string[]; rows: ReadonlyArray<readonly string[]> }) {
  return (
    <div className="scroll">
      <table className="table small ret-table">
        <caption className="ret-caption">{caption}</caption>
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={h} className={i === 0 ? "" : "num"}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r[0]}>
              {r.map((cell, i) => (
                <td key={i} className={i === 0 ? "" : "num"}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Medicare's surcharges, the marketplace credit and state tax, with each figure's source (charges.md §10.5). */
export function ChargeRules({ charges: c }: { charges: NonNullable<RetirementRulesView["charges"]> }) {
  return (
    <>
      <Card title={`Medicare surcharges (IRMAA), ${c.year}`}>
        <p className="small">
          Added to the monthly premiums, for each person on Medicare, by the income of two years before. The standard Part B premium is {premiumText(c.irmaa.standardPartB)} a month and is part of healthcare spending.
        </p>
        <RulesTable caption="Income, and the surcharge a month" head={["Tier", "Single", "Joint", "Part B", "Part D"]} rows={irmaaRows(c.irmaa).map((r) => [r.tier, r.single, r.joint, r.partB, r.partD])} />
      </Card>
      <Card title={`Marketplace premium tax credit, ${c.year}`}>
        <p className="small">
          The poverty line is {dollarsText(c.aca.povertyGuideline.one)} for one person and {dollarsText(c.aca.povertyGuideline.each)} for each further one. The credit is the benchmark premium less a share of income.
        </p>
        <div className="grid2">
          {c.aca.ruleSets.map((s) => (
            <div key={s.id}>
              <p>
                <strong>{s.label}</strong> {s.illustrative && <Badge tone="info">illustrative</Badge>}
                <br />
                <span className="muted small">{acaLimitText(s)}</span>
              </p>
              <RulesTable caption="Share of income paid before the credit" head={["Income over the poverty line", "Share"]} rows={acaRows(s).map((r) => [r.income, r.share])} />
            </div>
          ))}
        </div>
      </Card>
      <Card title={`State income tax, ${c.year}`}>
        <p className="small">{c.states.length === 0 ? "No state's income tax is modelled." : `Modelled for ${c.states.map((s) => s.name).join(", ")}. For any other state the plan says that its tax is not modelled.`}</p>
        {c.states.map((state) => (
          <div key={state.code} className="grid2">
            {state.ruleSets.map((s) => (
              <div key={s.id}>
                <p>
                  <strong>
                    {state.name}: {s.label}
                  </strong>{" "}
                  {s.disputed && <Badge tone="warn">challenged in court</Badge>}
                </p>
                <RulesTable caption="Rate on state taxable income above" head={["Rate", "Income"]} rows={stateBracketRows(s).map((r) => [r.rate, r.from])} />
              </div>
            ))}
          </div>
        ))}
      </Card>
      <Card title="Where these figures were read">
        <ul className="ret-plain">
          {c.figures.map((f) => (
            <li key={f.id} className="row space ret-verified">
              <span>
                {f.label} <span className="muted small">{f.source}</span>
              </span>
              <Badge tone={VERIFICATION_TEXT[f.status].tone}>{VERIFICATION_TEXT[f.status].label}</Badge>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
