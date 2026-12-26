import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { RunRequestResponse, SimRunView } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { runProgressView, runResponseView } from "../../lib/retirementStates.js";
import { ErrorText } from "../ui.js";
import { invalidateRetirement, isActiveRun } from "./queries.js";

/** What the run request said, carried to the run's page in the router's state. */
export interface RunNotice {
  reusedText?: string;
  /** What the refresh of the starting balances changed. */
  changes: string[];
}

export function runNoticeOf(state: unknown): RunNotice | null {
  if (typeof state !== "object" || state === null || !("runNotice" in state)) return null;
  const n = (state as { runNotice: unknown }).runNotice;
  if (typeof n !== "object" || n === null || !("changes" in n) || !Array.isArray(n.changes)) return null;
  const notice: RunNotice = { changes: n.changes.filter((c): c is string => typeof c === "string") };
  if ("reusedText" in n && typeof n.reusedText === "string") notice.reusedText = n.reusedText;
  return notice;
}

/** Route 14, then the run's page. `keep` runs on the stored starting values instead of today's (§5.4). */
export function useStartRun(scenarioId: string, today: string) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: ({ keep = false }: { keep?: boolean }) => api<RunRequestResponse>(`/retirement/scenarios/${scenarioId}/runs`, { method: "POST", body: { today, refresh: !keep } }),
    onSuccess: (resp) => {
      const { navigateTo, ...runNotice } = runResponseView(resp);
      invalidateRetirement(qc);
      void navigate(navigateTo, { state: { runNotice } });
    },
  });
}

/** Once the run or study being watched ends, every list, the scenario and the dashboard's card are read again. */
export function useRefreshWhenDone(work: { id: string; active: boolean } | undefined): void {
  const qc = useQueryClient();
  const watched = useRef<string | null>(null);
  const id = work?.id;
  const active = work?.active;
  useEffect(() => {
    if (id === undefined) return;
    if (active) watched.current = id;
    else if (watched.current === id) {
      watched.current = null;
      invalidateRetirement(qc);
    }
  }, [id, active, qc]);
}

/** Now, read again every second while `on`. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export function ProgressBar({ bp, label }: { bp: number; label: string }) {
  return <progress className="ret-progress" max={10_000} value={bp} aria-label={label} />;
}

/** A queued or running run: how far it is, for how long, and Cancel for the owner (§5.5). */
export function RunProgress({ run, isViewer }: { run: SimRunView; isViewer: boolean }) {
  const qc = useQueryClient();
  const now = useNow(isActiveRun(run));
  const p = runProgressView(run, now, isViewer);
  const cancel = useMutation({
    mutationFn: () => api<SimRunView>(`/retirement/runs/${run.id}/cancel`, { method: "POST" }),
    onSettled: () => invalidateRetirement(qc),
  });
  return (
    <section className="card" aria-label="Simulation progress">
      <div className="row space wrap">
        <strong role="status">{p.statusText}</strong>
        {p.canCancel && (
          <button type="button" className="secondary" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            {cancel.isPending ? "Cancelling…" : "Cancel"}
          </button>
        )}
      </div>
      <ProgressBar bp={p.progressBp} label="Paths simulated" />
      <p className="muted small">
        {p.percentText} · {p.pathsText} · {p.elapsedText}
      </p>
      <ErrorText error={cancel.error} />
    </section>
  );
}
