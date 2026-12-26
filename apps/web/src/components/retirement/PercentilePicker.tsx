import { useEffect, useState } from "react";
import type { RunPathResponse, SimSummary } from "@meridian/shared";
import { percentileErrorText } from "../../lib/retirementStates.js";
import { pathCaption, percentileChoices, type PercentileChoice } from "../../lib/retirementSummary.js";
import { ordinal } from "../../lib/retirementFormat.js";
import { Card, ErrorText } from "../ui.js";

/** Which simulated future the page follows (§5.5 item 4): the stored percentiles, any other on the slider. */
export function PercentilePicker({ summary, percentile, path, loading, error, onChange }: { summary: SimSummary; percentile: number; path: RunPathResponse | undefined; loading: boolean; error: unknown; onChange: (percentile: number) => void }) {
  const [at, setAt] = useState(percentile);
  useEffect(() => setAt(percentile), [percentile]);
  // One request when the slider rests, not one per step.
  useEffect(() => {
    if (at === percentile) return;
    const t = setTimeout(() => onChange(at), 350);
    return () => clearTimeout(t);
  }, [at, percentile, onChange]);
  // The slider moves with the chip at once: a slider still resting elsewhere would take the choice back.
  const choose = (p: number) => {
    setAt(p);
    onChange(p);
  };
  const { chips, shortcuts } = percentileChoices(summary, percentile);
  const known = percentileErrorText(error);
  const chip = (c: PercentileChoice, text: string) => (
    <button key={c.label} type="button" className="ret-chip" aria-pressed={c.selected} onClick={() => choose(c.percentile)}>
      {text}
    </button>
  );
  return (
    <Card title="Follow one future">
      <div className="row wrap" role="group" aria-label="Percentile by ending wealth">
        {chips.map((c) => chip(c, c.percentile === 50 ? "Median" : ordinal(c.percentile)))}
        {shortcuts.map((c) => chip(c, `${c.label} (${ordinal(c.percentile)})`))}
      </div>
      <label className="ret-slider">
        <span>
          Any percentile: <strong>{ordinal(at)}</strong>
        </span>
        <input type="range" min={1} max={99} value={at} onChange={(e) => setAt(Number(e.target.value))} />
      </label>
      {known ? <p className="notice">{known}</p> : <ErrorText error={error} />}
      {loading ? <p className="muted small">Simulating that path…</p> : path && <p className="muted small">{pathCaption(path, summary.paths)}</p>}
    </Card>
  );
}
