import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { MAX_QUERY_IDS, isInputDate, type AccountView, type TagView } from "@meridian/shared";
import { api, query } from "../../lib/api.js";
import { readReportFilters, REPORT_PRESETS, reportParams, type ReportFilters as Filters, type ReportParams, type ReportPreset } from "../../lib/reports.js";
import { useLocalToday } from "../../lib/useLocalToday.js";
import { LoadErrors } from "../ui.js";

/** The filters of the URL, and a setter that keeps everything else in it. */
export function useReportFilters(fallback: ReportPreset): { filters: Filters; today: string; params: URLSearchParams; set: (patch: Record<string, string | null>) => void } {
  const today = useLocalToday();
  const [params, setParams] = useSearchParams();
  const set = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(patch)) {
          if (value === null || value === "") next.delete(key);
          else next.set(key, value);
        }
        return next;
      },
      { replace: true },
    );
  return { filters: readReportFilters(params, today, fallback), today, params, set };
}

/** A report: the page's object, by its name and the query its CSV link sends too. */
export function useReport<T>(name: string, params: ReportParams) {
  return useQuery({ queryKey: ["reports", name, params], queryFn: () => api<T>(`/reports/${name}${query(params)}`) });
}

function Choice({ label, all, options, selected, onChange, disabledReason }: { label: string; all: string; options: ReadonlyArray<{ id: string; name: string }>; selected: string[]; onChange: (ids: string[]) => void; disabledReason?: string }) {
  if (disabledReason !== undefined) {
    return (
      <button type="button" className="secondary" disabled title={disabledReason}>
        {label}: does not apply
      </button>
    );
  }
  const names = selected.map((id) => options.find((o) => o.id === id)?.name ?? "(selected)");
  return (
    <details className="report-choice">
      <summary>
        {label}: {names.length === 0 ? all : names.length <= 2 ? names.join(", ") : `${names.length} selected`}
      </summary>
      <fieldset>
        <legend className="visually-hidden">{label}</legend>
        {options.map((o) => (
          <label key={o.id} className="inline">
            <input
              type="checkbox"
              checked={selected.includes(o.id)}
              disabled={!selected.includes(o.id) && selected.length >= MAX_QUERY_IDS}
              onChange={(e) => onChange(e.target.checked ? [...selected, o.id] : selected.filter((id) => id !== o.id))}
            />{" "}
            {o.name}
          </label>
        ))}
        {selected.length > 0 && (
          <button type="button" className="link small" onClick={() => onChange([])}>
            Clear
          </button>
        )}
      </fieldset>
    </details>
  );
}

/**
 * The one filter bar of the reports: period, accounts, tags and the CSV link, which is the page's
 * own query. Everything lives in the URL, so a report can be bookmarked.
 */
export function ReportFilters({ name, filters, params, set, tagsReason }: { name: string; filters: Filters; params: ReportParams; set: (patch: Record<string, string | null>) => void; /** Why tags do not apply to this report. */ tagsReason?: string }) {
  const accounts = useQuery({ queryKey: ["accounts"], queryFn: () => api<AccountView[]>("/accounts") });
  const tags = useQuery({ queryKey: ["tags"], queryFn: () => api<TagView[]>("/tags") });
  const setDate = (patch: { from?: string; to?: string }) => {
    const next = { from: filters.from, to: filters.to, ...patch };
    // A date being typed is not a date yet; the report keeps the last whole one.
    if (isInputDate(next.from) && isInputDate(next.to)) set({ ...next, period: null });
  };
  return (
    <>
      <div className="row wrap filters report-filters">
        <select
          value={filters.period}
          aria-label="Period"
          onChange={(e) => (e.target.value === "custom" ? set({ period: null, from: filters.from, to: filters.to }) : set({ period: e.target.value, from: null, to: null }))}
        >
          {REPORT_PRESETS.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
          <option value="custom">Custom dates</option>
        </select>
        {filters.period === "custom" && (
          <>
            <label className="inline">
              from <input type="date" key={`f${filters.from}`} defaultValue={filters.from} onChange={(e) => setDate({ from: e.target.value })} aria-label="From date" />
            </label>
            <label className="inline">
              to <input type="date" key={`t${filters.to}`} defaultValue={filters.to} onChange={(e) => setDate({ to: e.target.value })} aria-label="To date" />
            </label>
          </>
        )}
        <Choice
          label="Accounts"
          all="all"
          options={(accounts.data ?? []).map((a) => ({ id: a.id, name: a.closed ? `${a.name} (closed)` : a.name }))}
          selected={filters.accountIds}
          onChange={(ids) => set({ accountIds: ids.join(",") })}
        />
        <Choice label="Tags" all="any" options={(tags.data ?? []).map((t) => ({ id: t.id, name: `#${t.name}` }))} selected={filters.tagIds} onChange={(ids) => set({ tagIds: ids.join(",") })} {...(tagsReason === undefined ? {} : { disabledReason: tagsReason })} />
        <a className="report-csv" href={`/api/reports/${name}.csv${query(params)}`} download>
          Export CSV
        </a>
      </div>
      <LoadErrors of={[accounts, tags]} />
    </>
  );
}

export { reportParams };
