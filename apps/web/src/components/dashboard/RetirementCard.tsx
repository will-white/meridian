import { Link } from "react-router";
import type { DashboardView } from "@meridian/shared";
import { retirementCardView, type ReadyFigures } from "../../lib/retirementCard.js";
import { Card } from "../ui.js";

/**
 * The retirement block (strategies-outputs-web §5.8, UI-5): the default scenario's success rate
 * with what it counts, or what stands between the plan and one. Nothing for a viewer before a
 * profile exists.
 */
export function RetirementCard({ retirement, isViewer }: { retirement: DashboardView["retirement"]; isViewer: boolean }) {
  const v = retirementCardView(retirement, isViewer);
  if (v === null) return null;
  const figures = v.kind === "ready" ? v : v.kind === "running" ? v.previous : undefined;
  return (
    <Card title="Retirement" actions={<Link to={figures?.link.to ?? "/retirement"}>Open retirement plan</Link>}>
      {v.kind === "running" && (
        <>
          <p role="status">{v.title}</p>
          <progress className="dash-progress" max={10_000} value={v.progressBp} aria-label="Paths simulated" />
        </>
      )}
      {figures && <Figures figures={figures} previous={v.kind === "running"} />}
      {(v.kind === "setup" || v.kind === "no_run" || v.kind === "failed") && (
        <>
          <p>{v.title}</p>
          {v.kind === "no_run" && v.issuesText && <p className="small dash-warnings-line">{v.issuesText}</p>}
          <Link to={v.link.to}>{v.link.label}</Link>
        </>
      )}
    </Card>
  );
}

function Figures({ figures, previous }: { figures: ReadyFigures; previous: boolean }) {
  return (
    <div title={figures.title}>
      {previous && <p className="small muted">Previous run</p>}
      <div className={`dash-hero tone-${figures.tone}`}>{figures.hero}</div>
      <p className="dash-sub">{figures.countText}</p>
      <p className="small">{figures.wealthText}</p>
      <p className="small muted">{figures.runText}</p>
      {figures.staleText && <p className="small dash-warnings-line">{figures.staleText}</p>}
    </div>
  );
}
