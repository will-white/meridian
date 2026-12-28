import { useMemo, useState, type FormEvent } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { Bucket, isIsoDate, UuidList } from "@meridian/shared";
import type { AccountView, CategoryView, GoalView, RecurringList, TagView, TransactionList, TransactionView } from "@meridian/shared";
import { SEARCH_MAX_LENGTH } from "../lib/amounts.js";
import { api, query } from "../lib/api.js";
import { money, shortDate } from "../lib/format.js";
import { TRANSACTION_DRAG_TYPE, canDragToRecategorize, recategorizePrompt, ruleSavedNotice, type RulePromptTarget } from "../lib/recategorize.js";
import { buildManualTransaction, transferLabel, type ManualTransactionForm, type TransactionEditBody } from "../lib/register.js";
import { invalidateLedger, forgetTransaction, recategorizeOptions } from "../lib/registerMutations.js";
import { amountOfLines, type SplitRequestLine } from "../lib/splits.js";
import { useDebounced } from "../lib/useDebounced.js";
import { useLocalToday } from "../lib/useLocalToday.js";
import { useIsViewer } from "../components/investments/queries.js";
import { MoreFilters } from "../components/transactions/MoreFilters.js";
import { RowActions } from "../components/transactions/RowActions.js";
import { RulePrompt } from "../components/transactions/RulePrompt.js";
import { SamePurchase } from "../components/transactions/SamePurchase.js";
import { SplitEditor } from "../components/transactions/SplitEditor.js";
import { Badge, CurrentOption, Empty, ErrorText, LoadErrors } from "../components/ui.js";
import { confirmDiscard, hasUnsaved, useUnsavedForm } from "../lib/unsavedGuard.js";
import "./TransactionsPage.css";

type Transfers = "include" | "exclude" | "only";

/** Register filters that live in the URL, so plan cells, goals and recurring items can deep-link here. */
interface RegisterFilters {
  accountId: string;
  categoryId: string;
  goalId: string;
  recurringId: string;
  uncategorized: boolean;
  transfers: Transfers;
  from: string;
  to: string;
  /** Set by a plan cell's drill-down: only what the plan counts (on-budget accounts). */
  planScope: boolean;
  /** Phase 6, set by a report's drill-down or under "More filters": comma-separated ids and buckets, a payee's id or "none", and the goals' transfer legs. */
  accountIds: string;
  tagIds: string;
  payeeId: string;
  buckets: string;
  goalTransfers: boolean;
}

/** A comma-separated id list of the URL, or "" when it is not one. */
const idList = (raw: string | null): string => {
  const parsed = UuidList.safeParse(raw ?? "");
  return parsed.success ? parsed.data.join(",") : "";
};

function readFilters(params: URLSearchParams): RegisterFilters {
  const date = (key: string): string => {
    const v = params.get(key) ?? "";
    return isIsoDate(v) ? v : "";
  };
  const t = params.get("transfers");
  return {
    accountId: params.get("accountId") ?? "",
    categoryId: params.get("categoryId") ?? "",
    goalId: params.get("goalId") ?? "",
    recurringId: params.get("recurringId") ?? "",
    uncategorized: params.get("uncategorized") === "true",
    transfers: t === "exclude" || t === "only" ? t : "include",
    from: date("from"),
    to: date("to"),
    planScope: params.get("planScope") === "true",
    accountIds: idList(params.get("accountIds")),
    tagIds: idList(params.get("tagIds")),
    payeeId: params.get("payeeId") ?? "",
    buckets: (params.get("buckets") ?? "")
      .split(",")
      .filter((b) => Bucket.safeParse(b).success)
      .join(","),
    goalTransfers: params.get("goalTransfers") === "true",
  };
}

const FILTER_KEYS = ["accountId", "categoryId", "goalId", "recurringId", "uncategorized", "transfers", "from", "to", "planScope", "accountIds", "tagIds", "payeeId", "buckets", "goalTransfers"] as const;

export function TransactionsPage() {
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const f = useMemo(() => readFilters(searchParams), [searchParams]);
  // Bounded like the API's search (audit a8-ledger-ui-14): a maxLength does not trim a value set by code.
  const [q, setQ] = useState(() => (searchParams.get("q") ?? "").slice(0, SEARCH_MAX_LENGTH));
  const search = useDebounced(q, 250);
  const [prompt, setPrompt] = useState<RulePromptTarget | null>(null);
  const [splitting, setSplitting] = useState<string | null>(null);
  /** The row whose corrections (pair, mark as transfer, delete) are open. */
  const [correcting, setCorrecting] = useState<string | null>(null);
  const viewer = useIsViewer();
  /** The payee chosen under "More filters", whose name no listed row may carry. */
  const [pickedPayee, setPickedPayee] = useState<{ id: string; name: string } | null>(null);

  /** Another filter or search loads the rows anew, and a form open under one of them goes with it. */
  const leaveRows = (): boolean => {
    if (!hasUnsaved("transaction:row")) return true;
    if (!confirmDiscard("transaction:row")) return false;
    setSplitting(null);
    setCorrecting(null);
    return true;
  };
  const setFilter = (patch: Partial<RegisterFilters>) =>
    leaveRows() &&
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(patch)) {
          const off = value === "" || value === false || value === undefined || (key === "transfers" && value === "include");
          if (off) next.delete(key);
          else next.set(key, String(value));
        }
        return next;
      },
      { replace: true },
    );
  const clearFilters = () => setFilter(Object.fromEntries(FILTER_KEYS.map((k) => [k, ""])) as Partial<RegisterFilters>);
  const filtered = FILTER_KEYS.some((k) => (k === "transfers" ? f.transfers !== "include" : Boolean(f[k])));

  const accounts = useQuery({ queryKey: ["accounts"], queryFn: () => api<AccountView[]>("/accounts") });
  const categories = useQuery({ queryKey: ["categories"], queryFn: () => api<CategoryView[]>("/categories") });
  const tags = useQuery({ queryKey: ["tags"], queryFn: () => api<TagView[]>("/tags") });
  // Names for the deep-link chips; fetched only while that filter is on.
  const goals = useQuery({ queryKey: ["goals"], queryFn: () => api<GoalView[]>("/goals"), enabled: f.goalId !== "" });
  const recurring = useQuery({
    queryKey: ["recurring", "list", { status: "all", sort: "due" }],
    queryFn: () => api<RecurringList>(`/recurring${query({ status: "all", sort: "due" })}`),
    enabled: f.recurringId !== "",
  });
  const params = {
    q: search,
    accountId: f.accountId,
    categoryId: f.categoryId,
    goalId: f.goalId,
    recurringId: f.recurringId,
    uncategorized: f.uncategorized || undefined,
    transfers: f.transfers,
    from: f.from,
    to: f.to,
    planScope: f.planScope || undefined,
    accountIds: f.accountIds || undefined,
    tagIds: f.tagIds || undefined,
    payeeId: f.payeeId || undefined,
    buckets: f.buckets || undefined,
    goalTransfers: f.goalTransfers || undefined,
    limit: 100,
  };
  const txns = useInfiniteQuery({
    queryKey: ["transactions", params],
    queryFn: ({ pageParam }) => api<TransactionList>(`/transactions${query({ ...params, cursor: pageParam })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const invalidate = () => invalidateLedger(qc);
  const update = useMutation({
    mutationFn: ({ id, ...body }: { id: string } & Record<string, unknown>) => api<TransactionView>(`/transactions/${id}`, { method: "PATCH", body }),
    onSuccess: invalidate,
  });
  const categoryName = useMemo(() => new Map((categories.data ?? []).map((c) => [c.id, c.name])), [categories.data]);
  // Audit a8-ledger-ui-16 and -05: the row shows the pick while it saves; the rule prompt follows a saved change only.
  const recategorize = useMutation(
    recategorizeOptions(
      qc,
      (id) => (id ? (categoryName.get(id) ?? null) : null),
      ({ transaction, categoryId }) => setPrompt(recategorizePrompt(transaction, categoryId)),
    ),
  );
  // Audit a8-ledger-ui-04: payee, notes and tags.
  const edit = useMutation({
    mutationFn: ({ id, body }: { id: string; body: TransactionEditBody }) => api<TransactionView>(`/transactions/${id}`, { method: "PATCH", body }),
    onSuccess: () => {
      setCorrecting(null);
      invalidate();
      void qc.invalidateQueries({ queryKey: ["payees"] });
      void qc.invalidateQueries({ queryKey: ["tags"] });
    },
  });
  const [adding, setAdding] = useState(false);
  const addTransaction = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<TransactionView>("/transactions", { method: "POST", body }),
    onSuccess: () => {
      setAdding(false);
      invalidate();
      void qc.invalidateQueries({ queryKey: ["accounts"] });
    },
  });
  const saveSplit = useMutation({
    mutationFn: ({ id, splits }: { id: string; splits: SplitRequestLine[] }) => api<TransactionView>(`/transactions/${id}/splits`, { method: "PUT", body: { splits } }),
    onSuccess: () => {
      setSplitting(null);
      invalidate();
    },
  });
  // Audit a5-ingest-transfers-09 and -12: the register's corrections.
  const correct = useMutation({
    mutationFn: async (v: { id: string; action: "pair"; otherId: string } | { id: string; action: "transfer" } | { id: string; action: "delete" }): Promise<void> => {
      if (v.action === "pair") await api<TransactionView>(`/transactions/${v.id}/pair`, { method: "POST", body: { otherId: v.otherId } });
      else if (v.action === "transfer") await api<TransactionView>(`/transactions/${v.id}`, { method: "PATCH", body: { isTransfer: true } });
      else await api<{ ok: true }>(`/transactions/${v.id}`, { method: "DELETE" });
    },
    onSuccess: (_, v) => {
      setCorrecting(null);
      if (v.action === "delete") forgetTransaction(qc, v.id);
      invalidate();
      void qc.invalidateQueries({ queryKey: ["accounts"] });
    },
  });
  const [ruleNotice, setRuleNotice] = useState<string | null>(null);

  const goalName = f.goalId ? (goals.data?.find((g) => g.id === f.goalId)?.name ?? "goal") : null;
  const recurringName = f.recurringId ? (recurring.data?.items.find((r) => r.id === f.recurringId)?.name ?? "recurring item") : null;
  const items = txns.data?.pages.flatMap((p) => p.items) ?? [];

  // The names behind a report's filters; several accounts or tags have a chip, one tag shows in the select.
  const namesOf = (ids: string, options: ReadonlyArray<{ id: string; name: string }> | undefined): string =>
    ids
      .split(",")
      .map((id) => options?.find((o) => o.id === id)?.name ?? "(selected)")
      .join(", ");
  const oneTag = f.tagIds !== "" && !f.tagIds.includes(",");
  const payeeName = f.payeeId === "" ? null : f.payeeId === "none" ? "none" : (items[0]?.payeeName ?? (pickedPayee?.id === f.payeeId ? pickedPayee.name : "(selected payee)"));
  const bucketList = f.buckets === "" ? [] : f.buckets.split(",");
  const bucketOf = new Map((categories.data ?? []).map((c) => [c.id, c.bucket as string]));
  /** Which lines of a split row the filters are about; null when they are about whole rows. */
  const countedLines: ((categoryId: string | null) => boolean) | null = f.categoryId
    ? (c) => c === f.categoryId
    : f.uncategorized
      ? (c) => c === null
      : bucketList.length > 0
        ? (c) => c !== null && bucketList.includes(bucketOf.get(c) ?? "")
        : null;

  const onCategoryChange = (t: TransactionView, value: string) => {
    setPrompt(null);
    recategorize.mutate({ transaction: t, categoryId: value === "" ? null : value });
  };

  return (
    <>
      <div className="row space wrap">
        <h1>Transactions</h1>
        {!viewer && (
          <button type="button" className="secondary" onClick={() => confirmDiscard("transaction:new") && setAdding(!adding)} aria-expanded={adding}>
            {adding ? "Close" : "Add transaction"}
          </button>
        )}
      </div>
      {adding && !viewer && (
        <AddTransaction accounts={(accounts.data ?? []).filter((a) => !a.closed)} categories={(categories.data ?? []).filter((c) => !c.hidden)} pending={addTransaction.isPending} error={addTransaction.error} onSave={(body) => addTransaction.mutate({ ...body })} />
      )}
      <SamePurchase viewer={viewer} />
      <div className="row wrap filters">
        <input placeholder="Search payee, description, notes…" aria-label="Search transactions" value={q} onChange={(e) => leaveRows() && setQ(e.target.value)} className="grow" maxLength={SEARCH_MAX_LENGTH} />
        <select value={f.accountId} onChange={(e) => setFilter({ accountId: e.target.value, accountIds: "" })} aria-label="Account">
          <option value="">{f.accountIds !== "" ? "Several accounts" : "All accounts"}</option>
          {(accounts.data ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
          <CurrentOption value={f.accountId} options={accounts.data ?? []} label="(selected account)" />
        </select>
        <select value={f.categoryId} onChange={(e) => setFilter({ categoryId: e.target.value, uncategorized: false })} aria-label="Category">
          <option value="">All categories</option>
          {(categories.data ?? [])
            .filter((c) => !c.hidden || c.id === f.categoryId)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          <CurrentOption value={f.categoryId} options={categories.data ?? []} label="(selected category)" />
        </select>
        <select value={f.transfers} onChange={(e) => setFilter({ transfers: e.target.value as Transfers })} aria-label="Transfers">
          <option value="include">With transfers</option>
          <option value="exclude">Hide transfers</option>
          <option value="only">Transfers only</option>
        </select>
        <select value={oneTag ? f.tagIds : ""} onChange={(e) => setFilter({ tagIds: e.target.value })} aria-label="Tag">
          <option value="">{f.tagIds !== "" && !oneTag ? "Several tags" : "All tags"}</option>
          {(tags.data ?? []).map((g) => (
            <option key={g.id} value={g.id}>
              #{g.name}
            </option>
          ))}
          <CurrentOption value={oneTag ? f.tagIds : ""} options={tags.data ?? []} label="(selected tag)" />
        </select>
        <label className="inline">
          <input type="checkbox" checked={f.uncategorized} onChange={(e) => setFilter({ uncategorized: e.target.checked, categoryId: e.target.checked ? "" : f.categoryId })} /> uncategorized only
        </label>
        <label className="inline">
          from <input type="date" value={f.from} max={f.to || undefined} onChange={(e) => setFilter({ from: e.target.value })} aria-label="From date" />
        </label>
        <label className="inline">
          to <input type="date" value={f.to} min={f.from || undefined} onChange={(e) => setFilter({ to: e.target.value })} aria-label="To date" />
        </label>
      </div>
      <MoreFilters values={f} accounts={accounts.data ?? []} tags={tags.data ?? []} set={setFilter} onPayee={setPickedPayee} />
      {(goalName !== null || recurringName !== null || filtered) && (
        <div className="filter-chips">
          {goalName !== null && (
            <span className="chip">
              Goal: <Link to="/goals">{goalName}</Link>
              <button className="link" onClick={() => setFilter({ goalId: "" })} aria-label="Remove goal filter">
                ×
              </button>
            </span>
          )}
          {recurringName !== null && (
            <span className="chip">
              Recurring: <Link to={`/recurring?focus=${f.recurringId}`}>{recurringName}</Link>
              <button className="link" onClick={() => setFilter({ recurringId: "" })} aria-label="Remove recurring filter">
                ×
              </button>
            </span>
          )}
          {f.accountIds !== "" && <FilterChip label={`Accounts: ${namesOf(f.accountIds, accounts.data)}`} remove="Remove accounts filter" onRemove={() => setFilter({ accountIds: "" })} />}
          {f.tagIds !== "" && !oneTag && <FilterChip label={`Any of the tags: ${namesOf(f.tagIds, tags.data)}`} remove="Remove tags filter" onRemove={() => setFilter({ tagIds: "" })} />}
          {payeeName !== null && <FilterChip label={`Payee: ${payeeName}`} remove="Remove payee filter" onRemove={() => setFilter({ payeeId: "" })} />}
          {bucketList.length > 0 && <FilterChip label={`In: ${bucketList.join(", ")}`} remove="Remove bucket filter" onRemove={() => setFilter({ buckets: "" })} />}
          {f.goalTransfers && <FilterChip label="Transfers to goals" remove="Remove goal transfers filter" onRemove={() => setFilter({ goalTransfers: false })} />}
          {f.planScope && (
            <span className="chip" title="The plan counts on-budget accounts only (plus the investment income feed), a split transaction by its lines, and a goal's transfers into its linked account">
              As the plan counts it
              <button className="link" onClick={() => setFilter({ planScope: false })} aria-label="Show rows the plan does not count too">
                ×
              </button>
            </span>
          )}
          {filtered && (
            <button className="link small" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      )}
      <LoadErrors of={[txns, accounts, categories, tags, goals, recurring]} />
      <ErrorText error={update.error} />
      <ErrorText error={recategorize.error} />
      {txns.isPending && <p className="muted">Loading transactions…</p>}
      {prompt && !viewer && (
        <RulePrompt
          key={`${prompt.payeeName}|${prompt.categoryId}`}
          target={prompt}
          categoryName={categoryName.get(prompt.categoryId)}
          onSaved={(changed) => {
            setPrompt(null);
            setRuleNotice(ruleSavedNotice(changed));
          }}
          onDismiss={() => setPrompt(null)}
        />
      )}
      {ruleNotice && (
        <p className="notice">
          {ruleNotice}{" "}
          <button className="link" onClick={() => setRuleNotice(null)}>
            dismiss
          </button>
        </p>
      )}
      {/* Only a loaded list can be empty; a failed load shows its error alone (audit b8-web-layout-13). */}
      {txns.data !== undefined && items.length === 0 && <Empty>No transactions match.</Empty>}
      {items.length > 0 && (
        // A wide register scrolls inside its box instead of widening the page (audit b8-web-layout-04).
        <div className="scroll register-scroll">
        <table className="table register">
          <thead>
            <tr>
              <th>Date</th>
              <th>Account</th>
              <th>Payee</th>
              <th>Category</th>
              <th className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {items.flatMap((t) => [
              <tr
                key={t.id}
                className={t.pending ? "pending" : ""}
                draggable={!viewer && canDragToRecategorize(t)}
                onDragStart={(e) => {
                  e.dataTransfer.setData(TRANSACTION_DRAG_TYPE, t.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                title={!viewer && canDragToRecategorize(t) ? "Drag onto a plan category to recategorize" : undefined}
              >
                <td className="nowrap">
                  {!viewer && canDragToRecategorize(t) && (
                    <span className="drag-handle" aria-hidden="true">
                      ⠿
                    </span>
                  )}
                  {shortDate(t.date)}
                </td>
                <td className="muted nowrap register-account">{t.accountName}</td>
                <td>
                  <div>
                    {t.payeeName ?? t.rawDescription}
                    {t.pending && <Badge tone="info">pending</Badge>}
                    {t.isTransfer && <Badge tone="neutral">transfer</Badge>}
                    {t.recurringId && (
                      <Link to={`/recurring?focus=${t.recurringId}`} className="badge badge-info" title="Linked to a recurring item">
                        recurring
                      </Link>
                    )}
                    {t.tags.map((tag) => (
                      <Badge key={tag} tone="neutral">
                        #{tag}
                      </Badge>
                    ))}
                  </div>
                  <div className="muted small" title={t.rawDescription}>
                    {t.rawDescription}
                    {t.memo ? ` · ${t.memo}` : ""}
                    {t.notes ? ` · ${t.notes}` : ""}
                  </div>
                </td>
                <td>
                  {t.isTransfer ? (
                    <div>
                      {viewer ? (
                        <span className="small">transfer</span>
                      ) : (
                        <button className="link small" onClick={() => update.mutate({ id: t.id, isTransfer: false })} title="Not a transfer: give it a category">
                          transfer · undo
                        </button>
                      )}
                      {/* Audit a8-ledger-ui-12: which row this leg is paired with. */}
                      <div className="muted small transfer-partner">{transferLabel(t)}</div>
                    </div>
                  ) : t.splits.length > 0 ? (
                    <div className="split-summary">
                      {t.splits.map((s) => (
                        <div key={s.id} className="small">
                          {s.categoryName ?? <span className="warn-text">uncategorized</span>} <span className="muted">{money(s.amountCents)}</span>
                          {s.memo ? <span className="muted"> · {s.memo}</span> : null}
                        </div>
                      ))}
                      {!viewer && (
                        <button className="link small" onClick={() => confirmDiscard("transaction:row:split") && setSplitting(splitting === t.id ? null : t.id)}>
                          edit split
                        </button>
                      )}
                    </div>
                  ) : viewer ? (
                    // Audit a8-ledger-ui-05: a viewer reads the category; nothing on the row changes it.
                    <span className={t.categoryId ? "" : "muted"}>{t.categoryName ?? "uncategorized"}</span>
                  ) : (
                    <>
                      <select
                        value={t.categoryId ?? ""}
                        onChange={(e) => onCategoryChange(t, e.target.value)}
                        className={t.categoryId ? "" : "unset"}
                        aria-label={`Category for ${t.payeeName ?? t.rawDescription}`}
                      >
                        <option value="">— uncategorized —</option>
                        {(categories.data ?? [])
                          .filter((c) => !c.hidden || c.id === t.categoryId)
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        <CurrentOption value={t.categoryId ?? ""} options={categories.data ?? []} label={t.categoryName ?? "(its category)"} />
                      </select>
                      <button className="link small" onClick={() => confirmDiscard("transaction:row:split") && setSplitting(splitting === t.id ? null : t.id)} title="Split this transaction across categories">
                        split
                      </button>
                    </>
                  )}
                  <button
                    className="link small"
                    onClick={() => {
                      if (!confirmDiscard("transaction:row:fields")) return;
                      correct.reset();
                      edit.reset();
                      setCorrecting(correcting === t.id ? null : t.id);
                    }}
                    aria-expanded={correcting === t.id}
                    title={viewer ? "The rows this one could be paired with" : t.isTransfer ? "Payee, notes and tags, or delete this transaction" : "Payee, notes and tags; pair with the other leg of a transfer, mark as a transfer, or delete"}
                  >
                    more
                  </button>
                </td>
                <td className={`num nowrap ${t.amountCents.startsWith("-") ? "neg" : "pos"}`}>
                  {countedLines !== null && t.splits.length > 0 ? (
                    <span title={`${money(amountOfLines(t, countedLines).toString())} of this ${money(t.amountCents)} transaction is ${f.categoryId ? "in the selected category" : f.uncategorized ? "uncategorized" : "in the selected buckets"}`}>
                      {money(amountOfLines(t, countedLines).toString())}
                      <span className="muted small"> of {money(t.amountCents)}</span>
                    </span>
                  ) : (
                    money(t.amountCents)
                  )}
                </td>
              </tr>,
              splitting === t.id && !t.isTransfer ? (
                <tr key={`${t.id}-split`} className="split-row">
                  <td colSpan={5}>
                    <SplitEditor
                      transaction={t}
                      categories={categories.data ?? []}
                      pending={saveSplit.isPending}
                      error={saveSplit.error}
                      onSave={(splits) => saveSplit.mutate({ id: t.id, splits })}
                      onCancel={() => {
                        setSplitting(null);
                        saveSplit.reset();
                      }}
                    />
                  </td>
                </tr>
              ) : null,
              correcting === t.id ? (
                <tr key={`${t.id}-actions`} className="split-row">
                  <td colSpan={5}>
                    <RowActions
                      transaction={t}
                      viewer={viewer}
                      pending={correct.isPending}
                      error={correct.error}
                      onPair={(otherId) => correct.mutate({ id: t.id, action: "pair", otherId })}
                      onMarkTransfer={() => correct.mutate({ id: t.id, action: "transfer" })}
                      onDelete={() => correct.mutate({ id: t.id, action: "delete" })}
                      onEdit={(body) => edit.mutate({ id: t.id, body })}
                      editPending={edit.isPending}
                      editError={edit.error}
                      onClose={() => setCorrecting(null)}
                    />
                  </td>
                </tr>
              ) : null,
            ])}
          </tbody>
        </table>
        </div>
      )}
      {txns.hasNextPage && (
        <div className="center">
          <button className="secondary" onClick={() => void txns.fetchNextPage()} disabled={txns.isFetchingNextPage}>
            {txns.isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </>
  );
}

/** One active filter of those under "More filters", with its remove button. */
function FilterChip({ label, remove, onRemove }: { label: string; remove: string; onRemove: () => void }) {
  return (
    <span className="chip">
      {label}
      <button className="link" onClick={onRemove} aria-label={remove}>
        ×
      </button>
    </span>
  );
}

const EMPTY_FORM: Omit<ManualTransactionForm, "date"> = { accountId: "", amount: "", payee: "", categoryId: "", notes: "" };

/**
 * A transaction entered by hand (audit a8-ledger-ui-04): a cash purchase, a check that has not
 * cleared. A feed or CSV row of the same purchase takes it over later instead of doubling it
 * (phase 1 decision 42).
 */
function AddTransaction({ accounts, categories, pending, error, onSave }: { accounts: AccountView[]; categories: CategoryView[]; pending: boolean; error: unknown; onSave: (body: Record<string, unknown>) => void }) {
  const today = useLocalToday();
  const [form, setForm] = useState<ManualTransactionForm>(() => ({ ...EMPTY_FORM, date: today }));
  const [problem, setProblem] = useState<string | null>(null);
  useUnsavedForm(form, "transaction:new");
  const set = (patch: Partial<ManualTransactionForm>) => setForm({ ...form, ...patch });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const built = buildManualTransaction(form, today);
    if (!built.ok) return setProblem(built.error);
    setProblem(null);
    onSave({ ...built.body });
  };
  return (
    <form className="card add-txn" onSubmit={submit} aria-label="Add a transaction">
      <div className="row wrap">
        <label>
          Account
          <select value={form.accountId} onChange={(e) => set({ accountId: e.target.value })}>
            <option value="">— choose —</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Date
          <input type="date" value={form.date} max={today} onChange={(e) => set({ date: e.target.value })} />
        </label>
        <label>
          Amount
          <input inputMode="decimal" value={form.amount} onChange={(e) => set({ amount: e.target.value })} placeholder="-12.50" />
        </label>
        <label className="grow">
          Payee
          <input value={form.payee} onChange={(e) => set({ payee: e.target.value })} maxLength={200} />
        </label>
        <label>
          Category
          <select value={form.categoryId} onChange={(e) => set({ categoryId: e.target.value })}>
            <option value="">— the payee's default —</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Notes
        <input value={form.notes} onChange={(e) => set({ notes: e.target.value })} maxLength={2000} />
      </label>
      <p className="muted small">Spending is negative. When the bank later sends the same purchase, its row takes this one over instead of adding a second.</p>
      <span className="row">
        <button type="submit" disabled={pending}>
          Add
        </button>
      </span>
      {problem && <p className="error">{problem}</p>}
      <ErrorText error={error} />
    </form>
  );
}
