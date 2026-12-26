import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BUCKET_NAMES, type AccountView, type Bucket, type PayeeList, type TagView } from "@meridian/shared";
import { api, query } from "../../lib/api.js";
import { PAYEE_MAX } from "../../lib/register.js";
import { useDebounced } from "../../lib/useDebounced.js";
import { Choice } from "../Choice.js";
import { LoadErrors } from "../ui.js";

/** The register filters a report's link can set, each comma-separated as in the URL. */
export interface MoreFilterValues {
  accountIds: string;
  tagIds: string;
  payeeId: string;
  buckets: string;
  goalTransfers: boolean;
  planScope: boolean;
}
export type MoreFilterPatch = Partial<MoreFilterValues> & { accountId?: string; categoryId?: string; uncategorized?: boolean; transfers?: "include" };

const BUCKETS = Object.keys(BUCKET_NAMES) as Bucket[];
const listOf = (raw: string): string[] => (raw === "" ? [] : raw.split(","));

/**
 * The register's less common filters, closed until asked for. Filters that exclude each other
 * (goal transfers are transfers and have no bucket) replace one another instead of giving an
 * empty list.
 */
export function MoreFilters({ values: v, accounts, tags, set, onPayee }: { values: MoreFilterValues; accounts: readonly AccountView[]; tags: readonly TagView[]; set: (patch: MoreFilterPatch) => void; /** The name behind the id just set, for its chip. */ onPayee: (payee: { id: string; name: string }) => void }) {
  const buckets = listOf(v.buckets);
  const [typed, setTyped] = useState("");
  const search = useDebounced(typed.trim(), 250);
  const found = useQuery({
    queryKey: ["payees", "suggest", search],
    queryFn: () => api<PayeeList>(`/payees${query({ q: search, limit: 20 })}`),
    enabled: search.length >= 2,
  });
  return (
    <details className="more-filters">
      <summary>More filters</summary>
      <div className="row wrap filters">
        <Choice
          label="Accounts"
          all="all"
          options={accounts.map((a) => ({ id: a.id, name: a.closed ? `${a.name} (closed)` : a.name }))}
          selected={listOf(v.accountIds)}
          onChange={(ids) => set({ accountIds: ids.join(","), accountId: "" })}
        />
        <Choice label="Tags" all="any" options={tags.map((t) => ({ id: t.id, name: `#${t.name}` }))} selected={listOf(v.tagIds)} onChange={(ids) => set({ tagIds: ids.join(",") })} />
        {BUCKETS.map((b) => (
          <label key={b} className="inline">
            <input
              type="checkbox"
              checked={buckets.includes(b)}
              onChange={(e) => set({ buckets: BUCKETS.filter((x) => (x === b ? e.target.checked : buckets.includes(x))).join(","), categoryId: "", uncategorized: false, goalTransfers: false })}
            />{" "}
            {BUCKET_NAMES[b]}
          </label>
        ))}
        <label className="inline">
          <input type="checkbox" checked={v.goalTransfers} onChange={(e) => set(e.target.checked ? { goalTransfers: true, buckets: "", categoryId: "", uncategorized: false, transfers: "include" } : { goalTransfers: false })} /> transfers to goals
        </label>
        <label className="inline">
          <input type="checkbox" checked={v.planScope} onChange={(e) => set({ planScope: e.target.checked })} /> as the plan counts it
        </label>
      </div>
      <div className="row wrap filters">
        <input placeholder="Payee…" aria-label="Find a payee" value={typed} maxLength={PAYEE_MAX} onChange={(e) => setTyped(e.target.value)} />
        {search.length >= 2 &&
          found.data?.items.map((p) => (
            <button
              key={p.id}
              type="button"
              className="link small"
              onClick={() => {
                onPayee(p);
                set({ payeeId: p.id });
                setTyped("");
              }}
            >
              {p.name}
            </button>
          ))}
        {search.length >= 2 && found.data?.items.length === 0 && <span className="muted small">No payee matches.</span>}
        <label className="inline">
          <input type="checkbox" checked={v.payeeId === "none"} onChange={(e) => set({ payeeId: e.target.checked ? "none" : "" })} /> without a payee
        </label>
      </div>
      <LoadErrors of={[found]} />
    </details>
  );
}
