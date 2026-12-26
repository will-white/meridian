import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type { AccountView, MappedTradeView, OfxCommitBody, OfxImportResult, OfxStatementView, RowChoice, SecurityChoice, SecurityView } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { money, shortDate } from "../../lib/format.js";
import { ledgerMatchText, previewWarningText, tradeRowMarker } from "../../lib/importMapping.js";
import { tradeTypeLabel, tradeTypeTone } from "../../lib/investmentForms.js";
import { formatQuantity, signedMoney } from "../../lib/investments.js";
import { undoResultText } from "../../lib/ledgerCorrections.js";
import { localToday } from "../../lib/plan.js";
import { invalidateInvestments, useIsViewer } from "../investments/queries.js";
import { Badge, Card, Empty, ErrorText, LoadErrors } from "../ui.js";
import { Suspects } from "./Suspects.js";
import { IMPORT_HISTORY_KEY, useImportUndo, ImportUndoPanel } from "./ImportHistory.js";
import {
  accountsFor,
  correctionText,
  initialOfxChoices,
  MAX_OFX_BYTES,
  ofxCommitBody,
  ofxCommitIssue,
  ofxCommitLabel,
  ofxPreviewOptions,
  ofxResultText,
  ofxStatementLabel,
  ofxStatementRequest,
  otherAccountQuestion,
  toBase64,
  willSetBalance,
  type OfxChoices,
} from "./ofxForm.js";
import { ImportsAreOwnerOnly } from "./PositionsImport.js";
import { nextFileKey, PREVIEW_KEY } from "./previewQuery.js";
import { SecurityChoiceCell } from "./SecurityChoiceCell.js";
import { SplitRatio } from "./TradesImport.js";
import { confirmDiscard, useUnsavedGuard } from "../../lib/unsavedGuard.js";

/**
 * The OFX and QFX import (docs/design/phase-6/polish.md §2): the file names its columns itself,
 * so there is no mapping. A file may hold several statements; each is previewed, imported and
 * undone on its own. The account comes from the last import of the same statement account.
 */
export function OfxImport({ accounts }: { accounts: readonly AccountView[] | undefined }) {
  const viewer = useIsViewer();
  if (viewer) return <ImportsAreOwnerOnly what="OFX and QFX files" />;
  return <OfxImportEditor accounts={accounts ?? []} />;
}

function OfxImportEditor({ accounts }: { accounts: readonly AccountView[] }) {
  const today = useMemo(() => localToday(), []);
  const [file, setFile] = useState({ name: "", base64: "", key: 0 });
  const [fileError, setFileError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const request = useMemo(() => ({ today }), [today]);
  const overview = useQuery(ofxPreviewOptions(file.base64, file.key, request));

  const onFile = async (chosen: File | undefined) => {
    if (!chosen) return;
    if (chosen.size > MAX_OFX_BYTES) {
      setFileError("The file is larger than 5 MB; download a shorter date range.");
      setFile({ name: chosen.name, base64: "", key: nextFileKey() });
      return;
    }
    const bytes = new Uint8Array(await chosen.arrayBuffer());
    setFileError(chosen.size === 0 ? "The file is empty." : null);
    setSelected(0);
    setFile({ name: chosen.name, base64: toBase64(bytes), key: nextFileKey() });
  };

  const p = overview.data;
  const statement = p?.statements.find((s) => s.index === selected) ?? p?.statements[0];
  return (
    <>
      <Card title="1. File">
        <div className="row wrap">
          <label className="file">
            <input type="file" accept=".ofx,.qfx,application/x-ofx,application/vnd.intu.qfx" onChange={(e) => void onFile(e.target.files?.[0])} />
            {file.name || "Choose OFX or QFX file…"}
          </label>
          {p && p.statements.length > 1 && (
            <select value={statement?.index} onChange={(e) => confirmDiscard("import:choices") && setSelected(Number(e.target.value))} aria-label="Statement">
              {p.statements.map((s) => (
                <option key={s.index} value={s.index}>
                  {ofxStatementLabel(s)}
                </option>
              ))}
            </select>
          )}
        </div>
        <p className="muted small">
          Bank, card and investment statements as your institution offers them for Quicken or Money ("Web Connect"). Importing the same file again, or one that overlaps with a CSV, adds nothing twice.
          {p && p.statements.length > 1 ? " This file has several statements: import them one at a time." : ""}
        </p>
        {fileError && <p className="error">{fileError}</p>}
        {p?.institution && <p className="muted">From {p.institution}</p>}
        <Notes of={p?.warnings ?? []} />
      </Card>
      {overview.isFetching && !p && <p className="muted">Reading file…</p>}
      <LoadErrors of={[overview]} />
      {p && p.statements.length === 0 && <Empty>The file holds no statement.</Empty>}
      {statement && <Statement key={`${file.key}-${statement.index}`} overview={statement} current={!overview.isPlaceholderData} accounts={accounts} fileBase64={file.base64} fileKey={file.key} today={today} />}
    </>
  );
}

function Notes({ of }: { of: readonly string[] }) {
  if (of.length === 0) return null;
  return (
    <ul className="muted small">
      {of.slice(0, 50).map((w, i) => (
        <li key={i}>{w}</li>
      ))}
    </ul>
  );
}

function Statement({ overview, current, accounts, fileBase64, fileKey, today }: { overview: OfxStatementView; current: boolean; accounts: readonly AccountView[]; fileBase64: string; fileKey: number; today: string }) {
  const qc = useQueryClient();
  const [choices, setChoices] = useState<OfxChoices>(() => initialOfxChoices(overview));
  const patch = (next: Partial<OfxChoices>) => setChoices((prev) => ({ ...prev, ...next }));
  const securities = useQuery({ queryKey: ["securities", "all"], queryFn: () => api<SecurityView[]>("/investments/securities"), enabled: overview.kind === "investment" });

  const request = overview.refusal ? null : ofxStatementRequest(overview, choices, today);
  const detail = useQuery(ofxPreviewOptions(fileBase64, fileKey, request));
  const answered = request === null ? overview : detail.data?.statements[0];
  // While the first choice is previewed, or when it is refused, the file's own preview stays on screen.
  const s = answered ?? overview;
  const isCurrent = request === null ? current : answered !== undefined && !detail.isPlaceholderData;

  const undo = useImportUndo();
  const commit = useMutation({
    mutationFn: (body: OfxCommitBody) => api<OfxImportResult>("/import/ofx/commit", { method: "POST", body }),
    onSuccess: () => {
      invalidateInvestments(qc);
      // The rows just imported are stored now: the preview runs again and marks them.
      for (const queryKey of [["transactions"], IMPORT_HISTORY_KEY, PREVIEW_KEY]) void qc.invalidateQueries({ queryKey });
    },
  });

  const patchRow = (rowIndex: number, change: { security?: SecurityChoice | undefined } | { split?: RowChoice["split"] }) =>
    setChoices((prev) => {
      const rows = new Map(prev.rows);
      const { security, split } = { ...rows.get(rowIndex), ...change } as RowChoice;
      if (security === undefined && split === undefined) rows.delete(rowIndex);
      else rows.set(rowIndex, { rowIndex, ...(security ? { security } : {}), ...(split ? { split } : {}) });
      return { ...prev, rows };
    });

  // The file until its statement is in; what was chosen for this statement when another one is picked.
  useUnsavedGuard(!commit.isSuccess && !overview.refusal, "import:file");
  const [opened] = useState(choices);
  useUnsavedGuard(!commit.isSuccess && choices !== opened, "import:choices");

  const issue = ofxCommitIssue(s, choices);
  const onCommit = () => {
    const question = otherAccountQuestion(s, choices.accountId, accounts);
    if (question !== null && !window.confirm(question)) return;
    undo.reset();
    commit.mutate(ofxCommitBody(fileBase64, s, choices, today));
  };
  const candidates = accountsFor(s, accounts);
  const setsBalance = willSetBalance(s, choices);

  return (
    <>
      <Card title="2. Account">
        <p className="ofx-statement">{ofxStatementLabel(s)}</p>
        {s.refusal ? (
          <p className="imp-bar imp-bar-bad">{s.refusal.message}</p>
        ) : (
          <div className="row wrap">
            <select value={choices.accountId} onChange={(e) => patch({ accountId: e.target.value })} aria-label="Account">
              <option value="">Into account…</option>
              {candidates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            {s.bank && (
              <label className="inline">
                <input type="checkbox" checked={choices.flipSigns} onChange={(e) => patch({ flipSigns: e.target.checked })} /> money out is positive in this file
              </label>
            )}
          </div>
        )}
        {!s.refusal && s.suggestedAccountId !== null && s.suggestedAccountId === choices.accountId && <p className="muted small">The account this statement went into the last time.</p>}
        {!s.refusal && candidates.length === 0 && (
          <Empty>
            Add {s.kind === "investment" ? "a brokerage or retirement account" : "a bank or card account"} first (<Link to="/accounts">Accounts page</Link>).
          </Empty>
        )}
        <Notes of={s.warnings} />
      </Card>
      <LoadErrors of={[detail, securities]} />
      {!s.refusal && (
        <Card
          title="3. Preview"
          actions={
            <span className="muted small">
              {s.bank && `${s.bank.totalRows} rows · ${s.bank.duplicateCount} already imported${s.bank.changedCount > 0 ? ` · ${s.bank.changedCount} changed` : ""}`}
              {s.investment && `${s.investment.totalTrades} trades · ${s.investment.duplicateCount} already imported${s.investment.changedCount > 0 ? ` · ${s.investment.changedCount} changed` : ""} · ${s.investment.totalPositions} positions`}
              {` · ${s.errorCount} unreadable`}
              {isCurrent ? "" : " · updating…"}
            </span>
          }
        >
          {s.errors.length > 0 && (
            <ul className="errors">
              {s.errors.map((e, i) => (
                <li key={i}>
                  row {e.rowIndex + 1}: {e.message}
                </li>
              ))}
              {s.errorCount > s.errors.length && <li>and {s.errorCount - s.errors.length} more</li>}
            </ul>
          )}
          {s.bank && <BankPreview bank={s.bank} card={s.kind === "card"} choices={choices} setsBalance={setsBalance} patch={patch} />}
          {s.investment && <InvestmentPreview inv={s.investment} choices={choices} setsBalance={setsBalance} patch={patch} patchRow={patchRow} securities={securities.data ?? []} />}
          <div className="row wrap imp-commit">
            {/* Only a preview that answers what is on screen is committed. */}
            <button type="button" onClick={onCommit} disabled={issue !== null || !isCurrent || commit.isPending}>
              {commit.isPending ? "Importing…" : ofxCommitLabel(s, choices)}
            </button>
            {issue && <span className="muted small">{issue}</span>}
          </div>
          <ErrorText error={commit.error} />
          {commit.data && !undo.data && (
            <p className="notice">
              {ofxResultText(commit.data)}{" "}
              {(commit.data.trades?.securitiesCreated ?? 0) + (commit.data.positions?.securitiesCreated ?? 0) > 0 && <Link to="/investments/securities?chip=review">Review the new securities</Link>}{" "}
              <button type="button" className="link" disabled={undo.isPending || undo.askedId !== null} onClick={() => undo.ask(commit.data.importLogId)}>
                Undo this import
              </button>
            </p>
          )}
          {commit.data && !undo.data && <Notes of={(commit.data.trades?.warnings ?? []).map((w) => (w.rowIndex !== undefined ? `row ${w.rowIndex + 1}: ${w.message}` : w.message))} />}
          {undo.data && <p className="notice">{undoResultText(undo.data)}</p>}
          <ImportUndoPanel undo={undo} />
        </Card>
      )}
    </>
  );
}

type Patch = (next: Partial<OfxChoices>) => void;

function BankPreview({ bank, card, choices, setsBalance, patch }: { bank: NonNullable<OfxStatementView["bank"]>; card: boolean; choices: OfxChoices; setsBalance: boolean; patch: Patch }) {
  const [showAll, setShowAll] = useState(false);
  const rows = showAll ? bank.rows : bank.rows.slice(0, 25);
  return (
    <>
      <Suspects count={bank.suspectCount} of={bank.suspects} why="under another bank id, another text or another day" checked={choices.importSuspects} onChange={(importSuspects) => patch({ importSuspects })} />
      {bank.changedCount > 0 && (
        <p className="imp-bar imp-bar-warn">
          {bank.changedCount} transaction{bank.changedCount === 1 ? "" : "s"} already in the ledger {bank.changedCount === 1 ? "has" : "have"} another day, amount or text in this file and will be changed to it. Undoing the import puts {bank.changedCount === 1 ? "it" : "them"} back.
        </p>
      )}
      {bank.corrections.length > 0 && (
        <div className="imp-bar imp-bar-warn">
          The bank corrected earlier transactions. Nothing is changed for you: edit or delete them in the register.
          <ul>
            {bank.corrections.map((c) => (
              <li key={c.rowIndex}>{correctionText(c)}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="scroll">
        <table className="table small imp-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Description</th>
              <th className="num">Amount</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.rowIndex} className={r.duplicate || r.suspect ? "muted" : ""}>
                <td>{shortDate(r.date)}</td>
                <td>
                  {r.description}
                  {r.memo ? <span className="muted"> · {r.memo}</span> : null}
                  {r.note ? <span className="muted small"> ({r.note})</span> : null}
                </td>
                <td className={`num ${r.amountCents.startsWith("-") ? "neg" : "pos"}`}>{money(r.amountCents)}</td>
                <td>
                  {r.duplicate && <Badge tone={r.changed ? "warn" : "neutral"}>{r.changed ? "will be changed" : "already imported"}</Badge>}
                  {r.suspect && <Badge tone="warn">probably there</Badge>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ShowAll shown={rows.length} of={bank.rows.length} total={bank.totalRows} onAll={() => setShowAll(true)} />
      {bank.balance && (
        <div className="row wrap">
          <label className="inline">
            <input type="checkbox" checked={setsBalance} disabled={!bank.balance.canRecord} onChange={(e) => patch({ setBalance: e.target.checked })} /> record the balance of {shortDate(bank.balance.date)}:{" "}
            {money(choices.flipBalance ? (-BigInt(bank.balance.amountCents)).toString() : bank.balance.amountCents)}
          </label>
          {setsBalance && (
            <label className="inline">
              <input type="checkbox" checked={choices.flipBalance} onChange={(e) => patch({ flipBalance: e.target.checked })} /> with the other sign{card ? " (what you owe is negative in Meridian)" : ""}
            </label>
          )}
          {!bank.balance.canRecord && choices.accountId && <span className="muted small">The bank feed keeps this account's balance.</span>}
        </div>
      )}
    </>
  );
}

function ShowAll({ shown, of, total, onAll }: { shown: number; of: number; total: number; onAll: () => void }) {
  return (
    <>
      {of > shown && (
        <button type="button" className="link small" onClick={onAll}>
          show {of < total ? "the first " : "all "}
          {of} rows
        </button>
      )}
      {of === shown && total > of && <p className="muted small">The first {of} of {total} rows; all of them are imported.</p>}
    </>
  );
}

function InvestmentPreview({
  inv,
  choices,
  setsBalance,
  patch,
  patchRow,
  securities,
}: {
  inv: NonNullable<OfxStatementView["investment"]>;
  choices: OfxChoices;
  setsBalance: boolean;
  patch: Patch;
  patchRow: (rowIndex: number, change: { security?: SecurityChoice | undefined } | { split?: RowChoice["split"] }) => void;
  securities: readonly SecurityView[];
}) {
  const [showAll, setShowAll] = useState(false);
  const trades = showAll ? inv.trades : inv.trades.slice(0, 50);
  const positions = inv.asOf !== null && inv.totalPositions > 0;
  return (
    <>
      {inv.securities.length > 0 && (
        <>
          <p className="imp-line">Securities Meridian does not know yet</p>
          <ul className="ofx-securities">
            {inv.securities.map((x) => (
              <li key={x.rowIndex}>
                <SecurityChoiceCell security={x.security} choice={choices.rows.get(x.rowIndex)?.security} securities={securities} onChange={(security) => patchRow(x.rowIndex, { security })} />
              </li>
            ))}
          </ul>
        </>
      )}
      {inv.totalTrades > 0 && (
        <>
          <p className="imp-line">Transactions</p>
          <div className="scroll">
            <table className="table small imp-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Security</th>
                  <th className="num">Quantity</th>
                  <th className="num">Price</th>
                  <th className="num">Fee</th>
                  <th className="num">Amount</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {trades.map((t) => (
                  <OfxTradeRow key={`${t.rowIndex}-${t.sequence}-${t.externalId}`} t={t} split={choices.rows.get(t.rowIndex)?.split} onSplit={(split) => patchRow(t.rowIndex, { split })} />
                ))}
              </tbody>
            </table>
          </div>
          <ShowAll shown={trades.length} of={inv.trades.length} total={inv.totalTrades} onAll={() => setShowAll(true)} />
        </>
      )}
      {inv.skipped.length > 0 && (
        <details className="imp-skipped">
          <summary className="muted small">
            {inv.skipped.length} row{inv.skipped.length === 1 ? "" : "s"} skipped
          </summary>
          <Notes of={inv.skipped.map((x) => `row ${x.rowIndex + 1}: ${x.text}`)} />
        </details>
      )}
      {positions && (
        <>
          <p className="imp-line">
            Positions of {shortDate(inv.asOf!)} · {money(inv.totalValueCents)}
          </p>
          <label className="inline">
            <input type="checkbox" checked={choices.importPositions} onChange={(e) => patch({ importPositions: e.target.checked })} /> import the positions
          </label>
          {choices.importPositions && (
            <>
              {inv.existingSource !== null &&
                (inv.willReplace ? (
                  <p className="imp-bar imp-bar-warn">The account has positions for this day; they will be replaced.</p>
                ) : (
                  <p className="imp-bar imp-bar-bad">Positions for this day were entered by hand and are not replaced by a file.</p>
                ))}
              {inv.cash.choiceNeeded && (
                <fieldset className="imp-fees">
                  <legend>The statement states its cash twice. Which figure is the account's cash?</legend>
                  <label className="inline">
                    <input type="radio" name="ofx-cash" checked={(choices.cashChoice ?? inv.cash.used) === "positions"} onChange={() => patch({ cashChoice: "positions" })} /> the position{"'"}s: {money(inv.cash.positionsCents)}
                  </label>{" "}
                  <label className="inline">
                    <input type="radio" name="ofx-cash" checked={(choices.cashChoice ?? inv.cash.used) === "available"} onChange={() => patch({ cashChoice: "available" })} /> the balance: {money(inv.cash.availableCents ?? "0")}
                  </label>
                </fieldset>
              )}
              <div className="scroll">
                <table className="table small imp-table">
                  <thead>
                    <tr>
                      <th>Security</th>
                      <th className="num">Quantity</th>
                      <th className="num">Price</th>
                      <th className="num">Value</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {inv.positions.map((x) => (
                      <tr key={x.rowIndex}>
                        <td>
                          {x.security.ticker && <strong>{x.security.ticker}</strong>} {x.security.name}
                        </td>
                        <td className="num">{formatQuantity(x.quantity, 4)}</td>
                        <td className="num">{x.price === null ? "" : formatQuantity(x.price, 4)}</td>
                        <td className="num">{money(x.valueCents)}</td>
                        <td className="imp-flags">
                          <WarningBadge of={x.warnings} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="row wrap">
                <label className="inline">
                  <input type="checkbox" checked={setsBalance} onChange={(e) => patch({ setBalance: e.target.checked })} /> set the account{"'"}s balance to the total
                </label>
                {inv.incomplete && (
                  <label className="inline">
                    <input type="checkbox" checked={choices.acceptIncomplete} onChange={(e) => patch({ acceptIncomplete: e.target.checked })} /> some positions cannot be imported; import the rest, though the total will not match the
                    statement
                  </label>
                )}
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}

function WarningBadge({ of }: { of: readonly string[] }) {
  if (of.length === 0) return null;
  return (
    <span title={of.map(previewWarningText).join("; ")}>
      <Badge tone="warn">
        {of.length} note{of.length === 1 ? "" : "s"}
      </Badge>
    </span>
  );
}

function OfxTradeRow({ t, split, onSplit }: { t: MappedTradeView; split: RowChoice["split"]; onSplit: (split: RowChoice["split"]) => void }) {
  const marker = tradeRowMarker(t);
  const ledger = ledgerMatchText(t);
  const amount = BigInt(t.amountCents);
  const needsRatio = t.type === "split" && (split !== undefined || t.splitNum === null || t.splitDen === null);
  return (
    <tr className={t.duplicate && !t.changed ? "muted" : ""}>
      <td>{shortDate(t.date)}</td>
      <td>
        <Badge tone={tradeTypeTone(t.type)}>{tradeTypeLabel(t.type)}</Badge>
        {t.transferDirection && <span className="muted small"> {t.transferDirection}</span>}
        {t.type === "split" && !needsRatio && (
          <span className="muted small">
            {" "}
            {t.splitNum}:{t.splitDen}
          </span>
        )}
        {needsRatio && <SplitRatio split={split} onChange={onSplit} />}
      </td>
      <td>
        {t.security ? (
          <>
            {t.security.ticker && <strong>{t.security.ticker}</strong>} {t.security.name}
          </>
        ) : (
          <span className="muted">cash</span>
        )}
        <div className="muted small">{t.rawDescription}</div>
      </td>
      <td className="num">{t.quantity === null ? "" : formatQuantity(t.quantity, 4)}</td>
      <td className="num">{t.price === null ? "" : formatQuantity(t.price, 4)}</td>
      <td className="num muted">{BigInt(t.feeCents) === 0n ? "" : money(t.feeCents)}</td>
      <td className={`num ${amount < 0n ? "neg" : amount > 0n ? "pos" : ""}`}>{signedMoney(t.amountCents)}</td>
      <td className="imp-flags">
        {marker && <Badge tone={marker.tone}>{marker.text}</Badge>}
        {ledger && <span className="muted small">{ledger}</span>}
        <WarningBadge of={t.warnings} />
      </td>
    </tr>
  );
}
