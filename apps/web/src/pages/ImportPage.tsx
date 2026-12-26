import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { CsvDateFormat, type AccountView, type ConnectionView, type CsvKind, type CsvMappingInput, type CsvPreviewResponse, type ImportResult } from "@meridian/shared";
import { api } from "../lib/api.js";
import { money, shortDate } from "../lib/format.js";
import {
  bankColumnOptions,
  bankFirstRow,
  bankHasHeader,
  bankLineLabel,
  sameBankMapping,
  startBankTableAt,
  bankPreviewBody,
  bankResultText,
  columnValue,
  CSV_KINDS,
  csvKindFromParam,
  handBuiltBankMapping,
  setBankAmountMode,
  setBankColumn,
  setBankHasHeader,
  type BankColumnField,
  type BankPreviewBody,
} from "../lib/importMapping.js";
import { Suspects } from "../components/import/Suspects.js";
import { undoResultText } from "../lib/ledgerCorrections.js";
import { Badge, Card, Empty, ErrorText, LoadErrors } from "../components/ui.js";
import { useIsViewer } from "../components/investments/queries.js";
import { ImportsAreOwnerOnly, PositionsImport } from "../components/import/PositionsImport.js";
import { IMPORT_HISTORY_KEY, ImportHistory, useImportUndo, ImportUndoPanel } from "../components/import/ImportHistory.js";
import { OfxImport } from "../components/import/OfxImport.js";
import { AppImport } from "../components/import/AppImport.js";
import { TradesImport } from "../components/import/TradesImport.js";
import { nextFileKey, PREVIEW_KEY } from "../components/import/previewQuery.js";
import { useCsvPreview } from "../components/import/useCsvPreview.js";
import "./investments/investments.css";
import "../components/import/import.css";
import { confirmDiscard, useUnsavedGuard } from "../lib/unsavedGuard.js";

type Mapping = CsvMappingInput;
type BankCommitBody = { accountId: string; csvText: string; mapping: Mapping; importSuspects: boolean; saveProfile?: { id?: string; name: string } };

type FileKind = CsvKind | "ofx" | "app";
const FILE_KINDS: ReadonlyArray<readonly [FileKind, string]> = [...CSV_KINDS, ["ofx", "OFX / QFX"], ["app", "Another app"]];

/**
 * Import a file: a kind switch (`?kind=bank|positions|trades|ofx|app`) over the CSV
 * flows, which share the file → mapping → preview → commit skeleton, and the
 * OFX and QFX flow (Phase 6), which needs no mapping, and the history of another budgeting app. The latest imports of
 * every kind, each with its undo, are listed below. Bank
 * transactions are the Phase 1 flow; brokerage positions and trade history
 * are the Phase 3 flows (imports design §5), which only accept investment
 * accounts and the saved profiles of their own kind.
 */
export function ImportPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const param = searchParams.get("kind");
  const kind: FileKind = param === "ofx" || param === "app" ? param : csvKindFromParam(param);
  const accounts = useQuery({ queryKey: ["accounts"], queryFn: () => api<AccountView[]>("/accounts") });
  const connections = useQuery({ queryKey: ["connections"], queryFn: () => api<ConnectionView[]>("/connections") });
  const setKind = (next: FileKind) =>
    setSearchParams(
      (prev) => {
        const n = new URLSearchParams(prev);
        if (next === "bank") n.delete("kind");
        else n.set("kind", next);
        return n;
      },
      { replace: true },
    );
  const titles: Record<FileKind, string> = { ofx: "Import an OFX or QFX file", bank: "Import a bank CSV", positions: "Import brokerage positions", trades: "Import trade history", app: "Import another app's history" };
  return (
    <>
      <div className="row space wrap">
        <h1>{titles[kind]}</h1>
        <div className="inv-seg imp-kinds" role="group" aria-label="File kind">
          {FILE_KINDS.map(([k, label]) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => k !== kind && confirmDiscard("import") && setKind(k)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <LoadErrors of={[accounts, connections]} />
      {kind === "bank" && <BankImport accounts={accounts.data} connections={connections.data ?? []} />}
      {kind === "positions" && <PositionsImport key="positions" accounts={accounts.data} connections={connections.data ?? []} />}
      {kind === "trades" && <TradesImport key="trades" accounts={accounts.data} connections={connections.data ?? []} />}
      {kind === "ofx" && <OfxImport accounts={accounts.data} />}
      {kind === "app" && <AppImport accounts={accounts.data} />}
      <ImportHistory />
    </>
  );
}

function BankImport(props: { accounts: readonly AccountView[] | undefined; connections: readonly ConnectionView[] }) {
  const viewer = useIsViewer();
  if (viewer) return <ImportsAreOwnerOnly what="bank transactions" instead={<>Browse the <Link to="/transactions">transactions</Link> instead.</>} />;
  return <BankImportEditor {...props} />;
}

/**
 * The Phase 1 bank-transactions flow: file, account and saved profile → the
 * mapping editor (the server's guess, the profile's mapping, or a hand-built
 * start) → the preview with the rows already imported marked → commit. The
 * preview is a query keyed by its request (`useCsvPreview`), so it runs once
 * per change and the cards stay on screen while it does.
 */
function BankImportEditor({ accounts: accountList, connections: connectionList }: { accounts: readonly AccountView[] | undefined; connections: readonly ConnectionView[] }) {
  const qc = useQueryClient();
  const profiles = connectionList.filter((c) => c.type === "csv" && c.csvKind === "bank" && c.csvMapping);

  const [accountId, setAccountId] = useState("");
  const [fileName, setFileName] = useState("");
  const [csvText, setCsvText] = useState("");
  const [profileId, setProfileId] = useState("");
  const [mapping, setMapping] = useState<Mapping | null>(null);
  /** The owner changed the mapping: another account no longer replaces it with a new proposal. */
  const [ownMapping, setOwnMapping] = useState(false);
  const changeMapping = (m: Mapping) => {
    setOwnMapping(true);
    setMapping(m);
  };
  const forgetMapping = () => {
    setOwnMapping(false);
    setMapping(null);
  };
  const [saveName, setSaveName] = useState("");
  const [save, setSave] = useState(false);
  const [importSuspects, setImportSuspects] = useState(false);
  /** One per chosen file: keys the preview. */
  const [fileKey, setFileKey] = useState(0);

  const preview = useCsvPreview<BankPreviewBody, Mapping, CsvPreviewResponse>({
    path: "/import/csv/preview",
    fileKey,
    mapping,
    onMapping: setMapping,
    bodyFor: (m) => bankPreviewBody({ csvText, accountId, profileId, mapping: m }),
  });
  const commit = useMutation({
    // `alreadyImported` is the preview's count at this moment; the result line needs it after the preview has run again.
    mutationFn: (v: { body: BankCommitBody; alreadyImported: number }) => api<ImportResult>("/import/csv/commit", { method: "POST", body: v.body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["transactions"] });
      void qc.invalidateQueries({ queryKey: ["accounts"] });
      void qc.invalidateQueries({ queryKey: ["connections"] });
      void qc.invalidateQueries({ queryKey: IMPORT_HISTORY_KEY });
      // The rows just imported are in the ledger now: the preview runs again and marks them.
      void qc.invalidateQueries({ queryKey: PREVIEW_KEY });
    },
  });

  useUnsavedGuard(csvText !== "" && !commit.isSuccess, "import");

  // Audit a5-ingest-transfers-09: the import just committed can be taken back out; an earlier one from the history below.
  const undo = useImportUndo();

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    // Read first, then change everything in one render: the old file is never previewed under the new file's key.
    const text = await file.text();
    setFileName(file.name);
    forgetMapping();
    setImportSuspects(false);
    setFileKey(nextFileKey());
    commit.reset();
    undo.reset();
    setCsvText(text);
  };

  const p = preview.shown;
  /** The server answered the current request and found no mapping: the owner builds one. */
  const noGuess = preview.current && p?.mapping === null;
  const fresh = p ? p.totalRows - p.duplicateCount - (importSuspects ? 0 : p.suspectCount) : 0;

  return (
    <>
      <Card title="1. File and account">
        <div className="row wrap">
          <label className="file">
            <input type="file" accept=".csv,text/csv" onChange={(e) => void onFile(e.target.files?.[0])} />
            {fileName || "Choose CSV…"}
          </label>
          <select value={accountId} onChange={(e) => {
              setAccountId(e.target.value);
              setImportSuspects(false);
              // Whether charges are positive is read with the account's kind in view.
              if (!ownMapping) setMapping(null);
            }}
            required aria-label="Account">
            <option value="">Into account…</option>
            {(accountList ?? [])
              .filter((a) => !a.closed)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </select>
          <select
            value={profileId}
            onChange={(e) => {
              setProfileId(e.target.value);
              forgetMapping();
            }}
            aria-label="Saved mapping"
          >
            <option value="">Guess the columns</option>
            {profiles.map((pr) => (
              <option key={pr.id} value={pr.id}>
                Saved mapping: {pr.name}
              </option>
            ))}
          </select>
        </div>
        {/* Only a loaded list can be empty (audit b8-web-layout-13). */}
        {accountList !== undefined && accountList.length === 0 && <Empty>Create an account first (Accounts page).</Empty>}
      </Card>

      {preview.reading && <p className="muted">Reading file…</p>}
      <ErrorText error={preview.error} />

      {p && (
        <Card title="2. Column mapping">
          {p.guess && mapping && <BankGuessNote guess={p.guess} mapping={mapping} onUse={setMapping} />}
          {!mapping && noGuess && <p className="error">Could not guess the date and description columns. Pick them below.</p>}
          {p.sampleRows.length > 0 && (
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
          )}
          {(mapping || noGuess) && <MappingEditor mapping={mapping} sampleRows={p.sampleRows} firstRow={bankFirstRow(p)} topRows={p.topRows} onChange={changeMapping} />}
        </Card>
      )}

      {p && mapping && (
        <Card
          title="3. Preview"
          actions={
            <span className="muted">
              {p.totalRows} rows · {p.duplicateCount} already imported · {p.errors.length} unreadable{preview.updating ? " · updating…" : ""}
            </span>
          }
        >
          {p.errors.length > 0 && (
            <ul className="errors">
              {p.errors.slice(0, 5).map((e) => (
                <li key={e.rowIndex}>
                  row {e.rowIndex + 1}: {e.message}
                </li>
              ))}
            </ul>
          )}
          <Suspects count={p.suspectCount} of={p.suspects} why="from an OFX statement that gives another day" checked={importSuspects} onChange={setImportSuspects} />
          <table className="table small">
            <thead>
              <tr>
                <th>Date</th>
                <th>Description</th>
                <th className="num">Amount</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {p.rows.slice(0, 25).map((r) => (
                <tr key={r.rowIndex} className={r.duplicate ? "muted" : ""}>
                  <td>{shortDate(r.date)}</td>
                  <td>
                    {r.description}
                    {r.memo ? <span className="muted"> · {r.memo}</span> : null}
                  </td>
                  <td className={`num ${r.amountCents.startsWith("-") ? "neg" : "pos"}`}>{money(r.amountCents)}</td>
                  <td>
                    {r.duplicate && <Badge tone="neutral">duplicate</Badge>}
                    {p.suspects.some((x) => x.rowIndex === r.rowIndex) && <Badge tone="warn">probably there</Badge>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row wrap">
            <label className="inline">
              <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} /> save this mapping for
            </label>
            <input placeholder="Institution name" value={saveName} onChange={(e) => setSaveName(e.target.value)} disabled={!save} />
            <button
              type="button"
              onClick={() =>
                commit.mutate({
                  body: {
                    accountId,
                    csvText,
                    mapping,
                    importSuspects,
                    ...(save && saveName.trim() ? { saveProfile: { ...(profileId ? { id: profileId } : {}), name: saveName.trim() } } : {}),
                  },
                  alreadyImported: p.duplicateCount,
                })
              }
              // Only a preview that answers what is on screen is committed.
              disabled={!accountId || !preview.current || commit.isPending || p.totalRows === 0}
            >
              {commit.isPending ? "Importing…" : `Import ${fresh} new transaction${fresh === 1 ? "" : "s"}`}
            </button>
          </div>
          <ErrorText error={commit.error} />
          {commit.data && (
            <p className="notice">
              {bankResultText(commit.data, commit.variables?.alreadyImported ?? 0)}{" "}
              {commit.data.importLogId && !undo.data && (
                <button
                  className="link"
                  disabled={undo.isPending || undo.askedId !== null}
                  onClick={() => undo.ask(commit.data!.importLogId!)}
                >
                  Undo this import
                </button>
              )}
            </p>
          )}
        </Card>
      )}
      {undo.data && <p className="notice">{undoResultText(undo.data)}</p>}
      <ImportUndoPanel undo={undo} />
    </>
  );
}

/** Why the file is read the way it is, and the way back to the proposal once it was changed. */
function BankGuessNote({ guess, mapping, onUse }: { guess: NonNullable<CsvPreviewResponse["guess"]>; mapping: Mapping; onUse: (m: Mapping) => void }) {
  const same = sameBankMapping(mapping, guess.mapping);
  if (guess.reasons.length === 0) return null;
  return (
    <div className="notice imp-guess">
      <strong>{guess.layout ? `Looks like a ${guess.layout} file` : "What the file looks like"}</strong>
      <ul>
        {guess.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      {same ? (
        <span className="muted">The mapping below follows this. Check the first rows of the preview and change what is wrong.</span>
      ) : (
        <>
          The mapping below differs from this proposal.{" "}
          <button type="button" className="link" onClick={() => onUse(guess.mapping)}>
            Use the proposal
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The bank mapping editor. Columns are offered by header name while the mapping reads a header
 * row and by position otherwise (the bank mapper reads both); "first row is a header" carries
 * every column over (`setBankHasHeader`). The column choices come from the file's first row,
 * which the sample rows start with whichever way the preview read the file.
 */
function MappingEditor({
  mapping,
  sampleRows,
  firstRow,
  topRows,
  onChange,
}: {
  mapping: Mapping | null;
  sampleRows: readonly (readonly string[])[];
  firstRow: readonly string[];
  topRows: readonly (readonly string[])[];
  onChange: (m: Mapping) => void;
}) {
  if (!mapping) {
    return (
      <button className="secondary" onClick={() => onChange(handBuiltBankMapping(sampleRows))}>
        Build a mapping by hand
      </button>
    );
  }
  const hasHeader = bankHasHeader(mapping);
  const columnOptions = bankColumnOptions(firstRow, hasHeader).map((o, i) => (
    <option key={i} value={o.value}>
      {o.label}
    </option>
  ));
  const pick = (field: BankColumnField) => (e: React.ChangeEvent<HTMLSelectElement>) => onChange(setBankColumn(mapping, field, e.target.value));
  return (
    <div className="grid2">
      <label>
        Table starts at
        <select value={mapping.skipRows ?? 0} onChange={(e) => onChange(startBankTableAt(Number(e.target.value), topRows))}>
          {topRows.map((row, i) => (
            <option key={i} value={i}>
              {bankLineLabel(row, i)}
            </option>
          ))}
          {(mapping.skipRows ?? 0) >= topRows.length && <option value={mapping.skipRows}>line {(mapping.skipRows ?? 0) + 1}</option>}
        </select>
      </label>
      <label>
        Date column
        <select value={columnValue(mapping.date.column)} onChange={pick("date")}>
          {columnOptions}
        </select>
      </label>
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
      <label>
        Description column
        <select value={columnValue(mapping.description.column)} onChange={pick("description")}>
          {columnOptions}
        </select>
      </label>
      <label>
        Amount layout
        <select value={mapping.amount.mode} onChange={(e) => onChange(setBankAmountMode(mapping, e.target.value === "split" ? "split" : "single", firstRow))}>
          <option value="single">One signed amount column</option>
          <option value="split">Separate debit and credit columns</option>
        </select>
      </label>
      {mapping.amount.mode === "single" ? (
        <>
          <label>
            Amount column
            <select value={columnValue(mapping.amount.column)} onChange={pick("amount")}>
              {columnOptions}
            </select>
          </label>
          <label className="inline">
            <input
              type="checkbox"
              checked={mapping.amount.invert ?? false}
              onChange={(e) => mapping.amount.mode === "single" && onChange({ ...mapping, amount: { ...mapping.amount, invert: e.target.checked } })}
            />{" "}
            outflows are positive in this file
          </label>
        </>
      ) : (
        <>
          <label>
            Debit (money out) column
            <select value={columnValue(mapping.amount.debitColumn)} onChange={pick("debit")}>
              {columnOptions}
            </select>
          </label>
          <label>
            Credit (money in) column
            <select value={columnValue(mapping.amount.creditColumn)} onChange={pick("credit")}>
              {columnOptions}
            </select>
          </label>
        </>
      )}
      <label>
        Memo column <span className="muted">(optional)</span>
        <select value={columnValue(mapping.memo?.column)} onChange={pick("memo")}>
          <option value="">—</option>
          {columnOptions}
        </select>
      </label>
      <label>
        Bank transaction id column <span className="muted">(optional)</span>
        <select value={columnValue(mapping.externalId?.column)} onChange={pick("externalId")}>
          <option value="">— (dedupe by date, amount and description)</option>
          {columnOptions}
        </select>
      </label>
      <label className="inline">
        <input type="checkbox" checked={hasHeader} onChange={(e) => onChange(setBankHasHeader(mapping, e.target.checked, firstRow))} /> {(mapping.skipRows ?? 0) > 0 ? "that line is a header" : "first row is a header"}
      </label>
    </div>
  );
}
