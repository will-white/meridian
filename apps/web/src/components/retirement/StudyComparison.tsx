import { Fragment, useState } from "react";
import type { StudyResult } from "@meridian/shared";
import { countText } from "../../lib/retirementFormat.js";
import { studyTitle, type StudyNames } from "../../lib/retirementStudies.js";
import { checkRows, choiceRows, conditionRows, claimingDisagreement, claimingGrid, claimingShortList, conversionFacts, gainHeading, heirRateRows, partRows, REST_COLUMNS, taxesView, type ChoiceRow, type ClaimingGrid, type GridCell, type GridMeasure } from "../../lib/retirementStudyViews.js";
import { Badge, Card } from "../ui.js";
import { Seg } from "./Seg.js";

/** The winner on the paths that chose it, and on fresh ones (§12 item 2). */
export function FreshCheck({ result, names }: { result: StudyResult; names: StudyNames }) {
  const rows = checkRows(result, names);
  if (rows.length === 0) return null;
  const better = result.objective === "lifetime_income" ? "More income in" : "Leaves more in";
  return (
    <Card title="Does it hold up?">
      <div className="scroll">
        <table className="table small ret-table ret-stacked">
          <thead>
            <tr>
              <th scope="col">Measured</th>
              <th scope="col" className="num">
                {gainHeading(result)}
              </th>
              <th scope="col" className="num">
                {better}
              </th>
              <th scope="col" className="num">
                Futures funded
              </th>
              <th scope="col" className="num">
                Paths
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label} className={r.strong ? "ret-row-strong" : ""}>
                <th scope="row">{r.label}</th>
                <td className="num" data-label={gainHeading(result)}>
                  {r.gain}
                </td>
                <td className="num" data-label={better}>
                  {r.better}
                </td>
                <td className="num" data-label="Futures funded">
                  {r.success}
                </td>
                <td className="num" data-label="Paths">
                  {r.paths}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">The best of many choices is partly lucky on the futures that chose it. The fresh futures had no part in that, so theirs are the figures to use.{result.confirm?.failed && " When a choice does not hold, up to two more are checked, each on fresh futures of its own and by a stricter measure, so that trying again does not come down to luck."}</p>
    </Card>
  );
}

/** A combined answer: what to do, part by part, and what each part brings. */
export function WhatToDo({ result, names }: { result: StudyResult; names: StudyNames }) {
  const parts = partRows(result, names);
  if (parts === null) return null;
  const { rows, whole, shares } = parts;
  const alone = "On its own";
  const added = "Added to the others";
  const share = "Its share";
  return (
    <Card title={result.verdict === "beats_naive" ? "What to change" : "What led the search"}>
      <div className="scroll">
        <table className="table small ret-table ret-stacked ret-parts">
          <thead>
            <tr>
              <td />
              <th scope="col">Your plan</th>
              <th scope="col">The new choice</th>
              {shares && (
                <>
                  <th scope="col" className="num">
                    {alone}
                  </th>
                  <th scope="col" className="num">
                    {added}
                  </th>
                  <th scope="col" className="num">
                    {share}
                  </th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.part}>
                <th scope="row">{r.label}</th>
                <td data-label="Your plan">{r.plan}</td>
                <td data-label="The new choice">{r.changed ? <strong>{r.choice}</strong> : <span className="muted">No change</span>}</td>
                {shares && (
                  <>
                    <td className="num" data-label={alone}>
                      {r.alone}
                    </td>
                    <td className="num" data-label={added}>
                      {r.added}
                    </td>
                    <td className="num" data-label={share}>
                      {r.share}
                    </td>
                  </>
                )}
              </tr>
            ))}
            {shares && (
              <tr className="ret-row-strong">
                <th scope="row">All together</th>
                <td className="ret-wide" colSpan={4} />
                <td className="num" data-label={gainHeading(result)}>
                  {whole}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {shares && (
        <p className="muted small">
          {gainHeading(result)}, on the futures that decide. “On its own” changes that part alone; “added to the others” is what the whole choice would lose without it. The parts help or hinder each other, so neither column need add up. “Its share” does: what a part adds, averaged over every order of adding them.
        </p>
      )}
    </Card>
  );
}

/** What a combined answer rests on: the same choice under other returns and without the charges. The heirs' rate is in the taxes card. */
export function DependsOn({ result }: { result: StudyResult }) {
  const rows = conditionRows(result);
  if (rows.length === 0) return null;
  const heading = gainHeading(result);
  return (
    <Card title="What it depends on">
      <div className="scroll">
        <table className="table small ret-table ret-stacked">
          <thead>
            <tr>
              <th scope="col">If this holds</th>
              <th scope="col" className="num">
                {heading}
              </th>
              <th scope="col" className="num">
                Futures funded
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={r.strong ? "ret-row-strong" : ""}>
                <th scope="row">{r.label}</th>
                <td className="num" data-label={heading}>
                  {r.gain}
                  {r.note && <div className="muted">{r.note}</div>}
                </td>
                <td className="num" data-label="Futures funded">
                  {r.success}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">The same choice against your plan each time, both under that assumption. Another assumption could make another choice the best; change it in the run settings to search again. The heirs' tax rate is further down.</p>
    </Card>
  );
}

/** Every order or conversion tried, best first. A phone keeps three columns and opens a row for the rest. */
export function ChoiceTable({ result, names }: { result: StudyResult; names: StudyNames }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const rows = choiceRows(result, names);
  const toggle = (key: string) => {
    const next = new Set(open);
    if (!next.delete(key)) next.add(key);
    setOpen(next);
  };
  return (
    <Card title={result.combined === undefined ? "Every choice tried" : "The last round"}>
      {result.combined && (
        <p>
          The search ran {countText(result.combined.tried)} combinations, chosen step by step from {countText(result.combined.combinations)} and more. These went on to the full number of futures, some of them only to see whether every part is worth it.
        </p>
      )}
      <div className="scroll">
        <table className="table small ret-table ret-choices-table">
          <thead>
            <tr>
              <th scope="col">Choice</th>
              <th scope="col" className="num">
                Funded
              </th>
              <th scope="col" className="num">
                {gainHeading(result)}
              </th>
              {REST_COLUMNS.map((c) => (
                <th key={c} scope="col" className="num ret-wide">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Fragment key={r.key}>
                <ChoiceLine row={r} open={open.has(r.key)} onToggle={() => toggle(r.key)} />
                {open.has(r.key) && r.rest.length > 0 && (
                  <tr className="ret-narrow-row">
                    <td colSpan={3}>
                      <dl className="ret-more">
                        {r.rest.map((x) => (
                          <div key={x.label}>
                            <dt className="muted">{x.label}</dt>
                            <dd>{x.value}</dd>
                          </div>
                        ))}
                      </dl>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Averages over the futures each choice was scored on, in today's dollars; taxes and charges are over a lifetime. A choice that did not reach the last round was scored on fewer futures, so compare choices by the gain, which is measured on the futures they
        share. “Same as best” means this simulation cannot tell them apart.
      </p>
    </Card>
  );
}

function ChoiceLine({ row, open, onToggle }: { row: ChoiceRow; open: boolean; onToggle: () => void }) {
  return (
    <tr>
      <th scope="row">
        {row.choice}{" "}
        {row.badges.map((b) => (
          <Badge key={b.text} tone={b.tone}>
            {b.text}
          </Badge>
        ))}
        {row.issue && <div className="error ret-note">Not possible: {row.issue}</div>}
        {row.rest.length > 0 && (
          <div className="ret-narrow">
            <button type="button" className="link small" aria-expanded={open} aria-label={`${open ? "Fewer" : "More"} figures: ${row.choice}`} onClick={onToggle}>
              {open ? "Less" : "More"}
            </button>
          </div>
        )}
      </th>
      <td className="num">{row.success}</td>
      <td className="num">
        {row.gain}
        {row.gainNote && <div className="muted">{row.gainNote}</div>}
      </td>
      {REST_COLUMNS.map((c, i) => (
        <td key={c} className="num ret-wide">
          {row.rest[i]?.value ?? "—"}
        </td>
      ))}
    </tr>
  );
}

/** Lifetime taxes and charges beside the naive plan's, and for conversions how much moves and what the heirs' rate does. */
export function TaxesCard({ result, names }: { result: StudyResult; names: StudyNames }) {
  const taxes = taxesView(result, names);
  const facts = conversionFacts(result);
  const heirs = heirRateRows(result);
  if (taxes === null) return null;
  return (
    <Card title="Taxes over a lifetime, today's dollars">
      {facts.map((f) => (
        <p key={f}>{f}</p>
      ))}
      <div className="scroll">
        <table className="table small ret-table ret-stacked">
          <thead>
            <tr>
              <td />
              <th scope="col" className="num">
                {taxes.winner}
              </th>
              <th scope="col" className="num">
                {taxes.naive}
              </th>
              <th scope="col" className="num">
                Difference
              </th>
            </tr>
          </thead>
          <tbody>
            {taxes.rows.map((r) => (
              <tr key={r.label}>
                <th scope="row">{r.label}</th>
                <td className="num" data-label={taxes.winner}>
                  {r.winner}
                </td>
                <td className="num" data-label={taxes.naive}>
                  {r.naive}
                </td>
                <td className="num" data-label="Difference">
                  {r.difference}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">Averages.</p>
      {heirs.length > 0 && (
        <>
          <h3>If your heirs pay another rate</h3>
          <table className="table small ret-table ret-heirs">
            <thead>
              <tr>
                <th scope="col">Heirs' tax rate</th>
                <th scope="col" className="num">
                  {gainHeading({ kind: result.kind, objective: "after_tax_wealth" })}
                </th>
              </tr>
            </thead>
            <tbody>
              {heirs.map((h) => (
                <tr key={h.rate} className={h.own ? "ret-row-strong" : ""}>
                  <td>
                    {h.rate}
                    {h.own && " (your setting)"}
                  </td>
                  <td className="num">{h.gain}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">The same choice measured at each rate. Another rate could make another choice the best; change it in the run settings to search again.</p>
        </>
      )}
    </Card>
  );
}

// ---- Claiming ----

const MEASURES = [
  ["success", "Futures funded"],
  ["lifetime_income", "Lifetime income"],
] as const;

/** Every pair of claiming ages as one scale of one colour, the number printed in each cell (§12). */
export function ClaimingChoices({ result, names }: { result: StudyResult; names: StudyNames }) {
  const [measure, setMeasure] = useState<GridMeasure>(result.objective === "lifetime_income" ? "lifetime_income" : "success");
  const [all, setAll] = useState(false);
  const grid = claimingGrid(result, measure, names);
  if (grid === null) return null;
  const cells = grid.rows.flatMap((r) => r.cells).filter((c) => c !== null).length;
  const disagree = claimingDisagreement(result, names);
  const ranked = measure === result.objective;
  return (
    <Card title={measure === "success" ? "Futures funded, by claiming age" : "Income over a lifetime, by claiming age"} actions={<Seg label="What the grid shows" options={MEASURES} value={measure} onChange={setMeasure} />}>
      {disagree && <p>{disagree}</p>}
      <ShortList cells={claimingShortList(grid)} />
      <button type="button" className="secondary ret-narrow" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? "Hide the grid" : `Show all ${cells}`}
      </button>
      <div className={all ? "" : "ret-wide-block"}>
        <Grid grid={grid} label={`${studyTitle(result.kind)} ${measure === "success" ? "Futures funded" : "Lifetime income after tax"}`} />
      </div>
      <ul className="ret-legend small">
        <li>
          <span className="ret-cell-key best" aria-hidden="true" /> Highest
        </li>
        <li>
          <span className="ret-cell-key current" aria-hidden="true" /> Your plan
        </li>
        {ranked && (
          <li>
            <strong>=</strong> the same as the best, as far as this simulation can tell
          </li>
        )}
      </ul>
      <p className="muted small">
        {measure === "success"
          ? "Each cell is your plan's share plus the difference measured on the futures both were run on."
          : `Everything spent after tax plus what is left after tax, on average, in today's dollars.${ranked ? "" : " This study ranked futures funded, so these are plain averages, some over fewer futures than others."}`}
      </p>
    </Card>
  );
}

const cellClass = (c: GridCell) => `num ret-cell${c.best ? " best" : ""}${c.current ? " current" : ""}`;
const cellTitle = (c: GridCell) => [c.choice, c.text, ...(c.best ? ["highest"] : c.tied ? ["same as the best"] : []), ...(c.current ? ["your plan"] : [])].join(", ");

function Grid({ grid, label }: { grid: ClaimingGrid; label: string }) {
  const { rowPerson, columnPerson } = grid;
  return (
    <div className="scroll">
      <table className="table small ret-table ret-grid" aria-label={label}>
        <thead>
          {columnPerson !== undefined && (
            <tr>
              <td />
              <th scope="colgroup" colSpan={grid.columns.length}>
                {columnPerson} claims at
              </th>
            </tr>
          )}
          <tr>
            <th scope="col">{columnPerson === undefined ? "Claims at" : `${rowPerson} claims at`}</th>
            {columnPerson === undefined ? (
              <th scope="col" className="num">
                Result
              </th>
            ) : (
              grid.columns.map((c) => (
                <th key={c} scope="col" className="num">
                  {c}
                </th>
              ))
            )}
          </tr>
        </thead>
        <tbody>
          {grid.rows.map((r) => (
            <tr key={r.age}>
              <th scope="row">{r.age}</th>
              {r.cells.map((c, i) =>
                c === null ? (
                  <td key={i} className="num">
                    —
                  </td>
                ) : (
                  <td key={c.key} className={cellClass(c)} style={{ "--level": `${Math.round(c.level * 0.4)}%` } as React.CSSProperties} title={cellTitle(c)}>
                    {c.tied && !c.best && (
                      <>
                        <span aria-hidden="true">= </span>
                        <span className="ret-sr">same as the best: </span>
                      </>
                    )}
                    {c.text}
                    {c.best && <span className="ret-sr"> highest</span>}
                    {c.current && <span className="ret-sr"> your plan</span>}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ShortList({ cells }: { cells: GridCell[] }) {
  return (
    <ul className="ret-plain ret-narrow ret-short-list">
      {cells.map((c) => (
        <li key={c.key} className="row space">
          <span>
            {c.choice} {c.best ? <Badge tone="ok">highest</Badge> : c.tied && <Badge>same as best</Badge>}
            {c.current && <Badge tone="info">your plan</Badge>}
          </span>
          <strong>{c.text}</strong>
        </li>
      ))}
    </ul>
  );
}
