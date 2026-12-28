import type { SimSummary } from "@meridian/shared";
import { countText } from "../../lib/retirementFormat.js";
import { summaryView, type SummaryPerson } from "../../lib/retirementSummary.js";

/** The success rate, what it counts and how the money ends (§5.5 item 2). */
export function RunSummaryStrip({ summary, people }: { summary: SimSummary; people: readonly SummaryPerson[] | undefined }) {
  const v = summaryView(summary, people);
  return (
    <section className="card ret-summary" aria-label="Summary">
      <div className="ret-summary-main">
        <div className={`ret-hero tone-${v.tone}`}>{v.hero}</div>
        <div>
          <p>
            {v.countText}
            {v.intervalText && <span className="muted"> ({v.intervalText})</span>}.
          </p>
          <p className="muted small">
            {v.testText} {v.modelText}.
          </p>
          {v.coarseNote && <p className="small tone-warn">{v.coarseNote}.</p>}
        </div>
      </div>
      <div className="inv-stats">
        {v.tiles.map((t) => (
          <div key={t.label} className="inv-stat">
            <span className="k">{t.label}</span>
            <span className="v">{t.value}</span>
            {t.note && <span className="sub">{t.note}</span>}
          </div>
        ))}
      </div>
      {v.failure && (
        <>
          <p>{v.failure.text}.</p>
          <details className="ret-details">
            <summary>When the money first ran out, by year</summary>
            <ul className="ret-plain ret-bars">
              {v.failure.bars.map((b) => (
                <li key={b.year}>
                  <span className="small">
                    {b.year}
                    {b.ages && <span className="muted"> ({b.ages})</span>}
                  </span>
                  <span className="ret-bar" aria-hidden="true">
                    <span style={{ width: `${b.widthBp / 100}%` }} />
                  </span>
                  <span className="num small">{countText(b.count)}</span>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </section>
  );
}
