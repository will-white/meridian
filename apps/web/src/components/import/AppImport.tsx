import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { CsvDateFormat, MAX_HISTORY_CHARS, type AccountType, type AccountView, type Bucket, type CategoryView, type HistoryAccountChoice, type HistoryCategoryChoice, type HistoryMappingInput, type HistoryOptions, type HistoryPreviewResponse, type HistoryRunView } from "@meridian/shared";
import { balanceFieldLabel } from "../../lib/accountForms.js";
import { api } from "../../lib/api.js";
import { accountTypeLabel, money, shortDate } from "../../lib/format.js";
import {
  accountChoice,
  accountValue,
  categoryChoice,
  categorySummary,
  categoryValue,
  commitAccounts,
  countLines,
  handBuiltHistoryMapping,
  HISTORY_ACCOUNT_TYPES,
  HISTORY_FIELDS,
  knownApps,
  planLines,
  previewAccounts,
  runResultText,
  setHistoryAmountMode,
  setHistoryColumn,
  type AccountForm,
} from "../../lib/historyImport.js";
import { columnValue } from "../../lib/importMapping.js";
import { undoResultText } from "../../lib/ledgerCorrections.js";
import { monthLabel } from "../../lib/plan.js";
import { useUnsavedGuard } from "../../lib/unsavedGuard.js";
import { useIsViewer } from "../investments/queries.js";
import { Badge, Card, ErrorText, LoadErrors } from "../ui.js";
import { ImportUndoPanel, useImportUndo } from "./ImportHistory.js";
import { ImportsAreOwnerOnly } from "./PositionsImport.js";
import { nextFileKey } from "./previewQuery.js";
import { Suspects } from "./Suspects.js";
import { useCsvPreview } from "./useCsvPreview.js";

type Mapping = HistoryMappingInput;
type Options = HistoryOptions;
interface PreviewBody {
  csvText: string;
  mapping?: Mapping;
  accounts: HistoryAccountChoice[];
  options: Options;
}

const BUCKETS: ReadonlyArray<readonly [Bucket, string]> = [["income", "Income"], ["bills", "Bills"], ["spending", "Spending"], ["savings", "Savings"]];
const DEFAULT_OPTIONS: Options = { excluded: "transfer", importSuspects: false };

/**
 * The whole history of another budgeting app from one CSV (improvements, import lane): the file is
 * read by its layout, its accounts and categories are matched with the household's, and the preview
 * says what would be added. The worker does the import, so the page asks until it is done. The
 * undo takes all of it back.
 */
export function AppImport({ accounts }: { accounts: readonly AccountView[] | undefined }) {
  const viewer = useIsViewer();
  if (viewer) return <ImportsAreOwnerOnly what="another app's history" instead={<>Browse the <Link to="/transactions">transactions</Link> instead.</>} />;
  return <AppImportEditor accounts={accounts ?? []} />;
}

function AppImportEditor({ accounts }: { accounts: readonly AccountView[] }) {
  const qc = useQueryClient();
  const categories = useQuery({ queryKey: ["categories"], queryFn: () => api<CategoryView[]>("/categories") });
  const [file, setFile] = useState({ name: "", csvText: "", key: 0 });
  const [tooLarge, setTooLarge] = useState(false);
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [accountForms, setAccountForms] = useState<ReadonlyMap<string, AccountForm>>(new Map());
  const [categoryForms, setCategoryForms] = useState<ReadonlyMap<string, HistoryCategoryChoice>>(new Map());
  const [options, setOptions] = useState<Options>(DEFAULT_OPTIONS);
  const undo = useImportUndo();

  const preview = useCsvPreview<PreviewBody, Mapping, HistoryPreviewResponse>({
    path: "/import/app/preview",
    fileKey: file.key,
    mapping,
    onMapping: setMapping,
    bodyFor: (m) => (file.csvText === "" ? null : { csvText: file.csvText, ...(m ? { mapping: m } : {}), accounts: previewAccounts(accountForms), options }),
  });
  const commit = useMutation({ mutationFn: (body: Record<string, unknown>) => api<HistoryRunView>("/import/app/commit", { method: "POST", body }) });
  const importId = commit.data?.importLogId ?? null;
  const run = useQuery({
    queryKey: ["import-app-run", importId],
    queryFn: () => api<HistoryRunView>(`/import/app/${importId}`),
    enabled: importId !== null,
    refetchInterval: (q) => (q.state.data && q.state.data.status !== "running" ? false : 1000),
  });
  const state = importId === null ? null : (run.data ?? commit.data!);
  const done = state !== null && state.status !== "running";
  const ok = state?.status === "ok";
  useEffect(() => {
    if (!done) return;
    if (ok) {
      // What was chosen is in place now: the next preview starts from what the server remembers.
      setAccountForms(new Map());
      setCategoryForms(new Map());
    }
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "import-app-run" });
  }, [done, ok, qc]);
  const working = commit.isPending || (state !== null && !done);
  useUnsavedGuard(file.csvText !== "" && !working && !ok, "import");

  const onFile = async (chosen: File | undefined) => {
    if (!chosen) return;
    const csvText = await chosen.text();
    setTooLarge(csvText.length > MAX_HISTORY_CHARS);
    setMapping(null);
    setAccountForms(new Map());
    setCategoryForms(new Map());
    setOptions(DEFAULT_OPTIONS);
    commit.reset();
    undo.reset();
    setFile({ name: chosen.name, csvText: csvText.length > MAX_HISTORY_CHARS ? "" : csvText, key: nextFileKey() });
  };

  const p = preview.shown;
  const noGuess = preview.current && p?.mapping === null;
  const choices = (p?.categories ?? []).map((c) => categoryForms.get(c.key) ?? c.suggestion);
  const target = p ? commitAccounts(p, accountForms, accounts) : null;
  const fresh = p ? p.counts.fresh + (options.importSuspects ? p.counts.suspects : 0) : 0;
  const change = <T,>(set: (v: T) => void) => (v: T) => {
    commit.reset();
    set(v);
  };

  return (
    <>
      <Card title="1. The export of the other app">
        <p>
          One CSV file with every account and all the history. The export layouts of {knownApps.slice(0, -1).join(", ")} and {knownApps[knownApps.length - 1]} are known; for any other app, pick the columns yourself.
        </p>
        <label className="file">
          <input type="file" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values" disabled={working} onChange={(e) => void onFile(e.target.files?.[0])} />
          {file.name || "Choose CSV…"}
        </label>
        {tooLarge && <p className="error">This file is too large: at most {(MAX_HISTORY_CHARS / 1_000_000).toString()} million characters. Export it in parts, for example by year.</p>}
        <LoadErrors of={[categories]} />
      </Card>

      {preview.reading && <p className="muted">Reading file…</p>}
      <ErrorText error={preview.error} />

      {p && (
        <Card title="2. How the file is read">
          {p.reasons.length > 0 && (
            <div className="notice imp-guess">
              <strong>What the file looks like</strong>
              <ul>
                {p.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          )}
          {noGuess && <p className="error">Could not find a date, a payee and an amount column. Pick them below.</p>}
          <div className="scroll">
            <table className="table small">
              <tbody>
                {p.sampleRows.slice(0, 4).map((r, i) => (
                  <tr key={i}>
                    {r.map((c, j) => (
                      <td key={j}>{c}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {mapping ? (
            <details open={p.reasons.length === 0 || mapping.app === "other"}>
              <summary>Columns and amounts</summary>
              <HistoryMappingEditor mapping={mapping} headers={p.headers} onChange={change(setMapping)} />
            </details>
          ) : (
            noGuess && (
              <button type="button" className="secondary" onClick={() => setMapping(handBuiltHistoryMapping(p))}>
                Pick the columns by hand
              </button>
            )
          )}
          {mapping && (
            <label className="inline">
              <input type="checkbox" checked={mapping.joinSplitRows ?? false} onChange={(e) => change(setMapping)({ ...mapping, joinSplitRows: e.target.checked })} /> rows of the same day, payee and bank text with different categories are one purchase, split
              {p.looksSplit > 0 ? ` (${p.looksSplit} look like that)` : ""}
            </label>
          )}
          {p.errors.length > 0 && (
            <ul className="errors">
              {p.errors.slice(0, 5).map((e) => (
                <li key={e.rowIndex}>
                  line {e.rowIndex + 1}: {e.message}
                </li>
              ))}
              {p.errorCount > 5 && <li>and {p.errorCount - 5} more</li>}
            </ul>
          )}
        </Card>
      )}

      {p && mapping && p.accounts.length > 0 && (
        <>
          <Card title="3. Accounts">
            {p.remembered && <p className="muted">Filled in from your last import of this kind.</p>}
            <p className="muted small">The balance of an account you already have is not changed. Investment accounts are not offered: import their trades and positions instead.</p>
            <ul className="imp-map">
              {p.accounts.map((a) => (
                <AccountRow
                  key={a.name}
                  row={a}
                  form={accountForms.get(a.name) ?? { choice: a.suggestion, balance: "" }}
                  accounts={accounts}
                  onChange={(f) => change(setAccountForms)(new Map(accountForms).set(a.name, f))}
                />
              ))}
            </ul>
          </Card>

          <Card title="4. Categories">
            <p>{categorySummary(choices)}</p>
            <p className="muted small">A row left uncategorized goes by your rules and the payee's usual category.</p>
            {p.categories.length > 0 && (
              <details open={p.categories.length <= 12}>
                <summary>Change where they go</summary>
                <ul className="imp-map">
                  {p.categories.map((c, i) => (
                    <CategoryRow key={c.key} row={c} choice={choices[i]!} categories={categories.data ?? []} onChange={(next) => change(setCategoryForms)(new Map(categoryForms).set(c.key, next))} />
                  ))}
                </ul>
              </details>
            )}
          </Card>

          <Card title="5. Preview" actions={<span className="muted">{preview.updating ? "updating…" : ""}</span>}>
            <div className="grid2">
              <label>
                Rows the other app excluded
                <select value={options.excluded} onChange={(e) => change(setOptions)({ ...options, excluded: e.target.value as Options["excluded"] })}>
                  <option value="transfer">Keep them out of spending and income (as transfers)</option>
                  <option value="ordinary">Import them like any other row</option>
                  <option value="skip">Leave them out</option>
                </select>
              </label>
              <label>
                Only up to <span className="muted">(optional)</span>
                <input type="date" value={options.until ?? ""} onChange={(e) => change(setOptions)({ excluded: options.excluded, importSuspects: options.importSuspects, ...(e.target.value ? { until: e.target.value } : {}) })} />
              </label>
            </div>
            <p className="imp-line">
              {p.counts.read.toLocaleString("en-US")} transactions read, {fresh.toLocaleString("en-US")} to add
            </p>
            <ul className="imp-notes">
              {countLines(p).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <Suspects count={p.counts.suspects} of={p.suspects} why="with the same amount near the same day but another text or day" checked={options.importSuspects} onChange={(importSuspects) => change(setOptions)({ ...options, importSuspects })} />
            <div className="imp-plan" role="note">
              <strong>Your plan</strong>
              {planLines(p.plan).map((l) => (
                <p key={l}>{l}</p>
              ))}
            </div>
            <details>
              <summary>What is added per account and month</summary>
              <div className="scroll imp-months">
                <table className="table small">
                  <thead>
                    <tr>
                      <th>Month</th>
                      <th>Account</th>
                      <th className="num">Rows</th>
                      <th className="num">In</th>
                      <th className="num">Out</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.months.map((m) => (
                      <tr key={`${m.month}|${m.account}`}>
                        <td className="nowrap">{monthLabel(m.month)}</td>
                        <td>{m.account}</td>
                        <td className="num">{m.rows}</td>
                        <td className="num">{money(m.inCents)}</td>
                        <td className="num">{money(m.outCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
            <details open>
              <summary>The first rows as they will be</summary>
              <RowsTable p={p} />
            </details>
            {target && !target.ok && <p className="error">{target.error}</p>}
            <div className="row wrap imp-commit">
              <button
                type="button"
                disabled={!preview.current || working || ok || !target?.ok || p.counts.read === 0}
                onClick={() => target?.ok && commit.mutate({ csvText: file.csvText, mapping, accounts: target.accounts, categories: choices, options })}
              >
                {working ? "Importing…" : `Import ${fresh.toLocaleString("en-US")} new transaction${fresh === 1 ? "" : "s"}`}
              </button>
            </div>
          </Card>
        </>
      )}
      <ErrorText error={commit.error ?? run.error} />
      <div role="status">
        {working && <p className="muted">Importing. A large file takes up to a minute; you may leave this page, the import goes on. Changes you make in the register meanwhile wait for it.</p>}
        {state?.status === "error" && <p className="error">{state.message ?? "The import failed. Nothing was added."}</p>}
        {ok && state.result && (
          <p className="notice">
            {runResultText(state.result)} See them in the <Link to="/transactions">register</Link> and the <Link to="/reports">reports</Link>.{" "}
            {!undo.data && (
              <button type="button" className="link" disabled={undo.isPending || undo.askedId !== null} onClick={() => undo.ask(state.importLogId)}>
                Undo this import
              </button>
            )}
          </p>
        )}
        {undo.data && <p className="notice">{undoResultText(undo.data)}</p>}
      </div>
      <ImportUndoPanel undo={undo} />
    </>
  );
}

function AccountRow({ row, form, accounts, onChange }: { row: HistoryPreviewResponse["accounts"][number]; form: AccountForm; accounts: readonly AccountView[]; onChange: (f: AccountForm) => void }) {
  const { choice, balance } = form;
  const offered = accounts.filter((a) => HISTORY_ACCOUNT_TYPES.includes(a.type));
  return (
    <li>
      <div>
        <strong>{row.name}</strong>
        <div className="muted small">
          {row.rows.toLocaleString("en-US")} row{row.rows === 1 ? "" : "s"}, {shortDate(row.firstDate)} to {shortDate(row.lastDate)}; in {money(row.inCents)}, out {money(row.outCents)}
          {choice.action !== "skip" && row.duplicates > 0 ? `; ${row.duplicates.toLocaleString("en-US")} there already` : ""}
        </div>
      </div>
      <div className="imp-target">
        <select aria-label={`Where the rows of ${row.name} go`} value={accountValue(choice)} onChange={(e) => onChange({ choice: accountChoice(row.name, e.target.value, row), balance })}>
          <option value="new">A new account</option>
          <option value="skip">Skip these rows</option>
          <optgroup label="Into">
            {offered.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.closed ? " (closed)" : ""}
              </option>
            ))}
          </optgroup>
        </select>
        {choice.action === "new" && (
          <>
            <input aria-label={`Name of the new account for ${row.name}`} maxLength={200} value={choice.newName} onChange={(e) => onChange({ choice: { ...choice, newName: e.target.value }, balance })} />
            <select aria-label={`Type of the new account for ${row.name}`} value={choice.type} onChange={(e) => onChange({ choice: { ...choice, type: e.target.value as AccountType }, balance })}>
              {HISTORY_ACCOUNT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {accountTypeLabel(t)}
                </option>
              ))}
            </select>
            <input aria-label={`${balanceFieldLabel(choice.type)} today, ${row.name}`} placeholder={`${balanceFieldLabel(choice.type)} today (optional)`} inputMode="decimal" value={balance} onChange={(e) => onChange({ choice, balance: e.target.value })} />
            <label className="inline">
              <input type="checkbox" checked={choice.closed} onChange={(e) => onChange({ choice: { ...choice, closed: e.target.checked }, balance })} /> closed
            </label>
          </>
        )}
      </div>
    </li>
  );
}

function CategoryRow({ row, choice, categories, onChange }: { row: HistoryPreviewResponse["categories"][number]; choice: HistoryCategoryChoice; categories: readonly CategoryView[]; onChange: (c: HistoryCategoryChoice) => void }) {
  return (
    <li>
      <div>
        <strong>{row.key}</strong>
        <div className="muted small">
          {row.rows.toLocaleString("en-US")} row{row.rows === 1 ? "" : "s"}, {money(row.totalCents)}
        </div>
      </div>
      <div className="imp-target">
        <select aria-label={`Category for ${row.key}`} value={categoryValue(choice)} onChange={(e) => onChange(categoryChoice(row.key, e.target.value, row.suggestion))}>
          <option value="new">Create a category</option>
          <option value="none">Leave uncategorized</option>
          <option value="transfer">It is a transfer</option>
          {BUCKETS.map(([bucket, label]) => (
            <optgroup key={bucket} label={label}>
              {categories
                .filter((c) => c.bucket === bucket && (!c.hidden || (choice.action === "existing" && choice.categoryId === c.id)))
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.hidden ? " (hidden)" : ""}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        {choice.action === "new" && (
          <>
            <input aria-label={`Name of the new category for ${row.key}`} maxLength={100} value={choice.name} onChange={(e) => onChange({ ...choice, name: e.target.value })} onBlur={(e) => e.target.value.trim() === "" && onChange({ ...choice, name: row.key.slice(0, 100) })} />
            <select aria-label={`Section of the new category for ${row.key}`} value={choice.bucket} onChange={(e) => onChange({ ...choice, bucket: e.target.value as Bucket })}>
              {BUCKETS.map(([bucket, label]) => (
                <option key={bucket} value={bucket}>
                  {label}
                </option>
              ))}
            </select>
            <input aria-label={`Group of the new category for ${row.key}`} placeholder="Group (optional)" maxLength={100} value={choice.group} onChange={(e) => onChange({ ...choice, group: e.target.value })} />
          </>
        )}
      </div>
    </li>
  );
}

function RowsTable({ p }: { p: HistoryPreviewResponse }) {
  return (
    <div className="scroll">
      <table className="table small">
        <thead>
          <tr>
            <th>Date</th>
            <th>Account</th>
            <th>Payee</th>
            <th>Category</th>
            <th className="num">Amount</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {p.rows.slice(0, 25).map((r) => (
            <tr key={`${r.rowIndex}`} className={r.state === "new" ? "" : "muted"}>
              <td className="nowrap">{shortDate(r.date)}</td>
              <td>{r.account}</td>
              <td>
                {r.payee || r.original}
                {r.original && r.original !== r.payee && r.payee ? <span className="muted"> · {r.original}</span> : null}
                {r.notes ? <span className="muted"> · {r.notes}</span> : null}
              </td>
              <td>
                {r.lines.length > 0 ? r.lines.map((l, i) => <div key={i}>{`${l.category || "Uncategorized"} ${money(l.amountCents)}`}</div>) : r.transfer ? "Transfer" : r.category || "Uncategorized"}
                {r.tags.length > 0 ? <span className="muted"> #{r.tags.join(" #")}</span> : null}
              </td>
              <td className={`num ${r.amountCents.startsWith("-") ? "neg" : "pos"}`}>{money(r.amountCents)}</td>
              <td>
                {r.state === "duplicate" && <Badge tone="neutral">there already</Badge>}
                {r.state === "suspect" && <Badge tone="warn">probably there</Badge>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The columns of the file by name; an unnamed column cannot be picked. */
function HistoryMappingEditor({ mapping, headers, onChange }: { mapping: Mapping; headers: readonly string[]; onChange: (m: Mapping) => void }) {
  const names = [...new Set(headers.filter((h) => h.trim() !== ""))];
  const options = names.map((h) => (
    <option key={h} value={h}>
      {h}
    </option>
  ));
  const select = (label: string, value: string, set: (v: string) => void, optional = false) => (
    <label key={label}>
      {label} {optional && <span className="muted">(optional)</span>}
      <select value={value} onChange={(e) => set(e.target.value)}>
        {(optional || !names.includes(value)) && <option value={names.includes(value) ? "" : value}>—</option>}
        {options}
      </select>
    </label>
  );
  const amount = mapping.amount;
  return (
    <div className="grid2 imp-mapping">
      <label>
        Column names are on line
        <input type="number" className="imp-skip" min={1} max={101} value={(mapping.skipRows ?? 0) + 1} onChange={(e) => onChange({ ...mapping, skipRows: Math.min(100, Math.max(0, Math.trunc(Number(e.target.value)) - 1 || 0)) })} />
      </label>
      {select("Date column", columnValue(mapping.date.column), (v) => onChange(setHistoryColumn(mapping, "date", v)))}
      <label>
        Date format
        <select value={mapping.date.format} onChange={(e) => onChange({ ...mapping, date: { ...mapping.date, format: e.target.value as Mapping["date"]["format"] } })}>
          {CsvDateFormat.options.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </label>
      {select("Payee column", columnValue(mapping.payee.column), (v) => onChange(setHistoryColumn(mapping, "payee", v)))}
      <label>
        Amounts
        <select value={amount.mode} onChange={(e) => onChange(setHistoryAmountMode(mapping, e.target.value as Mapping["amount"]["mode"]))}>
          <option value="single">One signed amount column</option>
          <option value="split">Separate outflow and inflow columns</option>
          <option value="typed">Unsigned, with debit or credit in another column</option>
        </select>
      </label>
      {amount.mode === "split" ? (
        <>
          {select("Outflow column", columnValue(amount.outColumn), (v) => onChange({ ...mapping, amount: { ...amount, outColumn: v } }))}
          {select("Inflow column", columnValue(amount.inColumn), (v) => onChange({ ...mapping, amount: { ...amount, inColumn: v } }))}
        </>
      ) : (
        select("Amount column", columnValue(amount.column), (v) => onChange({ ...mapping, amount: { ...amount, column: v } }))
      )}
      {amount.mode === "typed" && select("Debit or credit column", columnValue(amount.typeColumn), (v) => onChange({ ...mapping, amount: { ...amount, typeColumn: v } }))}
      {amount.mode === "single" && (
        <label className="inline">
          <input type="checkbox" checked={amount.invert ?? false} onChange={(e) => onChange({ ...mapping, amount: { ...amount, invert: e.target.checked } })} /> money out is positive in this file
        </label>
      )}
      {HISTORY_FIELDS.map(([field, label]) => select(label, columnValue(mapping[field]?.column), (v) => onChange(setHistoryColumn(mapping, field, v)), true))}
    </div>
  );
}
