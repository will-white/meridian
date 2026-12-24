import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BaselinePreviewResponse, BaselineRefreshResponse, ProfileResponse } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { baselineBanner, baselineChangeLines, baselineConflictText, effectiveChangeLines } from "../../lib/retirementStates.js";
import { ErrorText } from "../ui.js";
import { invalidateRetirement, profileKey, useBaselinePreview } from "./queries.js";

/**
 * The as-of date of the balances the plan starts from, with Refresh for the owner (§5.2). A
 * profile that is not saved yet reads the live balances already, so it has nothing to refresh.
 */
export function BaselineBanner({ profile, today, isViewer }: { profile: ProfileResponse; today: string; isViewer: boolean }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const banner = baselineBanner(profile, isViewer);
  const close = (applied: boolean) => {
    setOpen(false);
    setDone(applied);
  };
  return (
    <div className={`ret-baseline row wrap ${banner.stale ? "stale" : ""}`} id="field-baseline" tabIndex={-1}>
      <span>
        {banner.text}. {banner.staleText && <span className="tone-warn">{banner.staleText}</span>}
      </span>
      {banner.canRefresh && profile.baselineStored && (
        <button
          type="button"
          className="secondary"
          onClick={() => {
            setDone(false);
            setOpen(true);
          }}
        >
          Refresh
        </button>
      )}
      <span role="status" className="small">
        {done && "Refreshed."}
      </span>
      {open && <RefreshDialog today={today} onClose={close} />}
    </div>
  );
}

function RefreshDialog({ today, onClose }: { today: string; onClose: (applied: boolean) => void }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLDialogElement>(null);
  const preview = useBaselinePreview(today, true);
  const apply = useMutation({
    mutationFn: (expectedHash: string) => api<BaselineRefreshResponse>("/retirement/baseline/refresh", { method: "POST", body: { today, expectedHash } }),
    onSuccess: (r) => {
      qc.setQueryData(profileKey(today), r.profile);
      invalidateRetirement(qc);
      onClose(true);
    },
    onError: (e) => {
      if (baselineConflictText(e) !== null) void preview.refetch();
    },
  });
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  const conflict = baselineConflictText(apply.error);
  return (
    <dialog
      ref={ref}
      className="ret-dialog"
      aria-labelledby="ret-refresh-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose(false);
      }}
    >
      <h2 id="ret-refresh-title">Refresh the starting balances</h2>
      {preview.isPending && <p className="muted">Loading…</p>}
      <ErrorText error={preview.error} />
      {preview.data && <RefreshPreview preview={preview.data} />}
      {conflict ? <p className="notice">{conflict}</p> : <ErrorText error={apply.error} />}
      <div className="row ret-dialog-actions">
        <button type="button" className="secondary" onClick={() => onClose(false)}>
          Cancel
        </button>
        <button type="button" disabled={!preview.data || preview.isFetching || apply.isPending} onClick={() => apply.mutate(preview.data!.proposedHash)}>
          {apply.isPending ? "Applying…" : "Apply"}
        </button>
      </div>
    </dialog>
  );
}

/** What the refresh changes: the balances and measured amounts, then the plan's own starting values. */
export function RefreshPreview({ preview }: { preview: BaselinePreviewResponse }) {
  const changes = baselineChangeLines(preview.changes);
  const effect = effectiveChangeLines(preview.effectiveBefore, preview.effectiveAfter);
  return (
    <>
      {changes.length === 0 ? (
        <p>Nothing has changed except the date.</p>
      ) : (
        <ul className="ret-plain ret-changes">
          {changes.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      {effect.length > 0 && (
        <>
          <h3>In the plan</h3>
          <ul className="ret-plain">
            {effect.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      )}
      <p className="muted small">What you typed stays as it is. Finished runs keep the balances they were made with.</p>
    </>
  );
}
