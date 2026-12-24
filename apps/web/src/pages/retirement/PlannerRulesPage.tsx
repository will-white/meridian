import { useState } from "react";
import { ASSET_CLASSES, assetClassLabel } from "../../lib/investments.js";
import { shortDate } from "../../lib/format.js";
import { percentInputValue } from "../../lib/retirementFormat.js";
import { bracketRows, flatRows, indexingRows, statusRows, VERIFICATION_TEXT } from "../../lib/retirementRules.js";
import { NO_LAW_CHANGE_TEXT, pendingLimitsNote, staleTablesNote } from "../../lib/retirementStates.js";
import { useLocalToday } from "../../lib/useLocalToday.js";
import { ChargeRules } from "../../components/retirement/ChargeRules.js";
import { useRetirementRules } from "../../components/retirement/queries.js";
import { Badge, Card, ErrorText } from "../../components/ui.js";

/**
 * The tax and Social Security rules the planner runs on, with where each figure was read (seams
 * C42): the published tables by year, the rule sets, how the figures grow after the last table,
 * the yield assumptions, what is left out, and the sources.
 */
export function PlannerRulesPage() {
  const rules = useRetirementRules(useLocalToday());
  const [chosen, setChosen] = useState<number | null>(null);
  if (rules.data === undefined) return rules.error ? <ErrorText error={rules.error} /> : <p className="muted">Loading…</p>;
  const r = rules.data;
  const year = r.years.find((y) => y.taxYear === chosen) ?? r.years[r.years.length - 1];
  const stale = staleTablesNote(r);
  const pending = pendingLimitsNote(r);
  return (
    <>
      <div className="row space wrap ret-page-head">
        <h2>Rules</h2>
        <span className="muted small">Planner data {r.dataVersion}</span>
      </div>
      {stale && <p className="notice">{stale}</p>}
      {pending && <p className="notice">{pending}</p>}
      {year && (
        <Card
          title={`Federal tax, ${year.taxYear}`}
          actions={
            r.years.length > 1 && (
              <label className="inline small">
                Year
                <select value={year.taxYear} onChange={(e) => setChosen(Number(e.target.value))}>
                  {r.years.map((y) => (
                    <option key={y.taxYear} value={y.taxYear}>
                      {y.taxYear}
                    </option>
                  ))}
                </select>
              </label>
            )
          }
        >
          <div className="grid2">
            <div className="scroll">
              <table className="table small ret-table">
                <caption className="ret-caption">Income tax rate on taxable income above</caption>
                <thead>
                  <tr>
                    <th>Rate</th>
                    <th className="num">Single</th>
                    <th className="num">Joint</th>
                  </tr>
                </thead>
                <tbody>
                  {bracketRows(year).map((b) => (
                    <tr key={b.rate}>
                      <td>{b.rate}</td>
                      <td className="num">{b.single}</td>
                      <td className="num">{b.joint}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="scroll">
              <table className="table small ret-table">
                <caption className="ret-caption">Limits and rates</caption>
                <tbody>
                  {flatRows(year).map((f) => (
                    <tr key={f.label}>
                      <td>{f.label}</td>
                      <td className="num">
                        {f.value}
                        {f.pending && <span className="muted"> (last year's)</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div className="scroll">
            <table className="table small ret-table ret-wrap-table">
              <caption className="ret-caption">Deductions and thresholds</caption>
              <thead>
                <tr>
                  <th />
                  <th className="num">Single</th>
                  <th className="num">Joint</th>
                </tr>
              </thead>
              <tbody>
                {statusRows(year).map((s) => (
                  <tr key={s.label}>
                    <td>{s.label}</td>
                    <td className="num">{s.single}</td>
                    <td className="num">{s.joint}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {r.charges && <ChargeRules charges={r.charges} />}
      <Card title="Rule sets">
        <p className="muted small">Each scenario runs under one of these.</p>
        <ul className="ret-items">
          {r.ruleSets.map((s) => (
            <li key={s.id} className="ret-item">
              <div>
                <strong>{s.label}</strong> {s.illustrative && <Badge tone="info">illustrative</Badge>}
              </div>
              {s.lawChanges.length === 0 ? (
                <p className="small">{NO_LAW_CHANGE_TEXT}</p>
              ) : (
                <ul className="small ret-law">
                  {s.lawChanges.map((c) => (
                    <li key={c.id}>
                      {c.label}. <span className="muted">{c.description}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      </Card>
      <Card title={`After ${r.lastPublishedYear}`}>
        <p className="small">Published tables end with {r.lastPublishedYear}. In later years these figures grow along each simulated path; every other figure stays as it is.</p>
        <details className="ret-details">
          <summary>{r.indexing.length} figures that grow</summary>
          <div className="scroll">
            <table className="table small ret-table">
              <thead>
                <tr>
                  <th>Figure</th>
                  <th>Follows</th>
                  <th>Rounding</th>
                </tr>
              </thead>
              <tbody>
                {indexingRows(r).map((x) => (
                  <tr key={x.label}>
                    <td>{x.label}</td>
                    <td>{x.follows}</td>
                    <td>{x.rounding}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </Card>
      <Card title="Taxable accounts: yearly income by asset class">
        <div className="scroll">
          <table className="table small ret-table">
            <thead>
              <tr>
                <th>Class</th>
                <th className="num">Dividend yield</th>
                <th className="num">Qualified</th>
                <th className="num">Interest above bills</th>
                <th className="num">Tax-exempt</th>
                <th className="num">Gains paid out</th>
              </tr>
            </thead>
            <tbody>
              {ASSET_CLASSES.map((c) => {
                const d = r.taxDrag[c];
                if (d === undefined) return null;
                return (
                  <tr key={c}>
                    <td>{assetClassLabel(c)}</td>
                    <td className="num">{`${percentInputValue(d.dividendYieldBp)}%`}</td>
                    <td className="num">{`${percentInputValue(d.qualifiedShareBp)}%`}</td>
                    <td className="num">{d.interestSpreadBp === null ? "—" : `${percentInputValue(d.interestSpreadBp)}%`}</td>
                    <td className="num">{`${percentInputValue(d.taxExemptShareBp)}%`}</td>
                    <td className="num">{`${percentInputValue(d.gainDistributionRateBp)}%`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="Social Security rules">
        <ul className="ret-plain">
          {r.socialSecurityRules.map((s) => (
            <li key={s.id} className="row space ret-verified">
              <span>{s.label}</span>
              <Badge tone={VERIFICATION_TEXT[s.status].tone}>{VERIFICATION_TEXT[s.status].label}</Badge>
            </li>
          ))}
        </ul>
      </Card>
      <Card title="Not in this version">
        <dl className="ret-dl">
          {r.notModelled.map((n) => (
            <div key={n.id}>
              <dt>{n.label}</dt>
              <dd className="muted small">{n.effect}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <Card title="Sources">
        <details className="ret-details">
          <summary>{r.sources.length} documents</summary>
          <ul className="ret-plain small">
            {r.sources.map((s, i) => (
              <li key={i}>
                {/^https:\/\//.test(s.url) ? (
                  <a href={s.url} target="_blank" rel="noreferrer">
                    {s.title}
                  </a>
                ) : (
                  s.title
                )}{" "}
                <span className="muted">
                  read {shortDate(s.retrieved)}, used in {s.file}
                </span>
              </li>
            ))}
          </ul>
        </details>
      </Card>
    </>
  );
}
