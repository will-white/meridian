import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PurchaseQuestionView } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { money, shortDate } from "../../lib/format.js";
import { invalidateLedger } from "../../lib/registerMutations.js";
import { ErrorText } from "../ui.js";
import "./SamePurchase.css";

export interface SamePurchaseAnswer {
  historyId: string;
  bankId: string;
  same: boolean;
}

/**
 * Rows of the bank that another app's history may have already, under its own words
 * (docs/improvements.md, "The end of a history"). Both count until someone says which it is.
 */
export function SamePurchaseList({ questions, viewer, busy, onAnswer }: { questions: readonly PurchaseQuestionView[]; viewer: boolean; busy: boolean; onAnswer: (answer: SamePurchaseAnswer) => void }) {
  if (questions.length === 0) return null;
  const one = questions.length === 1;
  return (
    <section className="panel same-purchase" aria-labelledby="same-purchase-title">
      <h2 id="same-purchase-title">{one ? "One purchase may be here twice" : `${questions.length} purchases may be here twice`}</h2>
      <p className="small muted">
        The bank sent {one ? "a transaction" : "transactions"} with the amount of {one ? "one" : "ones"} your imported history has, within a few days and under another text. Both are counted until {viewer ? "the owner answers" : "you answer"}.
      </p>
      <ul>
        {questions.map((q) => {
          const answer = (same: boolean) => onAnswer({ historyId: q.history.id, bankId: q.bank.id, same });
          const what = `${q.bank.description}, ${money(q.bank.amountCents)}`;
          return (
            <li key={`${q.history.id}:${q.bank.id}`}>
              <div className="same-purchase-rows">
                <Row from="History" row={q.history} />
                <Row from="Bank" row={q.bank} />
                <p className="small muted">
                  {q.accountName}
                  {q.part && ". The bank\u2019s amount is one part of the history\u2019s split transaction"}
                  {q.withOtherHalf && ". Both are transfers: one answer is for both accounts"}
                </p>
              </div>
              {!viewer && (
                <div className="same-purchase-buttons">
                  <button type="button" disabled={busy} onClick={() => answer(true)} aria-label={`Same purchase: ${what}`} title="Keep one: the bank's row, with the category, notes and tags of the history's">
                    Same purchase
                  </button>
                  <button type="button" disabled={busy} onClick={() => answer(false)} aria-label={`Two purchases: ${what}`} title="Keep both, and do not ask again">
                    Two purchases
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Row({ from, row }: { from: string; row: PurchaseQuestionView["history"] }) {
  return (
    <p>
      <span className="muted small">{from}</span> {shortDate(row.date)} · {row.description} · <strong>{money(row.amountCents)}</strong>
      {row.categoryName !== null && ` · ${row.categoryName}`}
      {row.pending && " · pending"}
    </p>
  );
}

export function SamePurchase({ viewer }: { viewer: boolean }) {
  const qc = useQueryClient();
  const questions = useQuery({ queryKey: ["transactions", "same-purchase"], queryFn: () => api<PurchaseQuestionView[]>("/transactions/same-purchase") });
  const answer = useMutation({
    mutationFn: (body: SamePurchaseAnswer) => api<{ ok: true }>("/transactions/same-purchase", { method: "POST", body }),
    // Also after a refusal: someone else may have answered.
    onSettled: () => {
      invalidateLedger(qc);
      void qc.invalidateQueries({ queryKey: ["accounts"] });
      void qc.invalidateQueries({ queryKey: ["recurring"] });
    },
  });
  return (
    <>
      <ErrorText error={questions.error ?? answer.error} />
      <SamePurchaseList questions={questions.data ?? []} viewer={viewer} busy={answer.isPending} onAnswer={answer.mutate} />
    </>
  );
}
