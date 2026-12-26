import { addDays, dayDiff, type IsoDate } from "./dates.js";
import { RECONCILE_TOLERANCE_CENTS } from "./decimal.js";
import { centsText } from "./investments.js";

/**
 * Deposits missing from a full-history account's trade history (gate finding owner-01). A
 * brokerage's trade export often leaves out the cash that paid for the trades. Rolling cash
 * forward from 0 is then wrong on every date before the first reported balance: the purchases
 * drive it below zero, and the whole missing deposit appears as growth on the statement's date.
 *
 * With a reported balance to compare with, the difference between the cash it implies and the
 * cash the history gives is counted as cash the account already had on the history's first day:
 * the same as working the statement's cash back through the trades, `cash(d) = cash(statement) -
 * movements in (d, statement]`. Without one, nothing says how much is missing beyond the most the
 * purchases overdrew, so nothing is added and a return cannot be computed.
 *
 * Small differences (interest not exported, a close that is not the statement's price) stay what
 * they were: a difference on the statement's date.
 */
export interface CashGap {
  /** The history's first day: `openingCents` counts from here on. */
  from: IsoDate;
  /** Cash added on `from`; 0 when no statement tells the amount, or when the history has too much cash. */
  openingCents: bigint;
  /** What does not add up: > 0 deposits missing (at least this much without a statement), < 0 withdrawals missing. */
  missingCents: bigint;
  /** The first reported balance, or null without one. */
  statementDate: IsoDate | null;
}

export interface CashGapInput {
  /** The first day of the history: its first trade, transfer or cash movement. */
  firstDate: IsoDate;
  /** Trade cash effects and external cash flows of all dates, any order. */
  movements: ReadonlyArray<{ date: IsoDate; cents: bigint }>;
  /** The first reported balance and the securities held that day at their prices (null when one has no price). */
  statement: { date: IsoDate; balanceCents: bigint; securitiesCents: bigint | null } | null;
}

/** A purchase may settle from a deposit booked a few days later: cash below zero for no longer than this is not a missing deposit. */
export const OVERDRAWN_GRACE_DAYS = 7;

/** The lowest cash (≤ 0) of any stretch below zero that lasted longer than the grace; `end` closes an open stretch. */
function lowestOverdraft(movements: ReadonlyArray<{ date: IsoDate; cents: bigint }>, end: IsoDate | null): bigint {
  const byDate = new Map<IsoDate, bigint>();
  for (const m of movements) byDate.set(m.date, (byDate.get(m.date) ?? 0n) + m.cents);
  let cash = 0n;
  let lowest = 0n;
  let since: IsoDate | null = null;
  let stretch = 0n;
  const close = (on: IsoDate | null) => {
    if (since !== null && (on === null || dayDiff(since, on) > OVERDRAWN_GRACE_DAYS) && stretch < lowest) lowest = stretch;
    since = null;
    stretch = 0n;
  };
  for (const date of [...byDate.keys()].sort()) {
    cash += byDate.get(date)!;
    if (cash <= -RECONCILE_TOLERANCE_CENTS) {
      since ??= date;
      if (cash < stretch) stretch = cash;
    } else close(date);
  }
  close(end);
  return lowest;
}

/** What the history's cash misses, or null when it adds up (or a statement on or before its first day anchors all of it). */
export function cashGapOf(input: CashGapInput): CashGap | null {
  const { firstDate, statement } = input;
  if (statement === null) {
    const lowest = lowestOverdraft(input.movements, null);
    return lowest === 0n ? null : { from: firstDate, openingCents: 0n, missingCents: -lowest, statementDate: null };
  }
  if (statement.date <= firstDate) return null;
  const before = input.movements.filter((m) => m.date <= statement.date);
  // A statement whose securities have no price tells no cash: only the overdraft itself is known.
  const lowest = lowestOverdraft(before, addDays(statement.date, OVERDRAWN_GRACE_DAYS + 1));
  if (statement.securitiesCents === null) return lowest === 0n ? null : { from: firstDate, openingCents: 0n, missingCents: -lowest, statementDate: statement.date };
  const tracked = before.reduce((sum, m) => sum + m.cents, 0n);
  const missing = statement.balanceCents - statement.securitiesCents - tracked;
  const size = missing < 0n ? -missing : missing;
  if (size < RECONCILE_TOLERANCE_CENTS) return null;
  const balance = statement.balanceCents < 0n ? -statement.balanceCents : statement.balanceCents;
  const material = size * 100n >= balance;
  if (!material && !(lowest < 0n && missing > 0n)) return null;
  return { from: firstDate, openingCents: missing > 0n ? missing : 0n, missingCents: missing, statementDate: statement.date };
}

/** Whether a return over a window starting on `from` rests on the gap: a window that starts on or after the statement does not. */
export function gapReaches(gap: CashGap, from: IsoDate): boolean {
  return gap.statementDate === null || from < gap.statementDate;
}

/** True when the amount is not known well enough to value the dates before the statement: no return can be computed. */
export function gapUnknown(gap: CashGap): boolean {
  return gap.missingCents > 0n && gap.openingCents === 0n;
}

/** The gap in a sentence for the owner, with what the figures assume and what to do. */
export function cashGapText(gap: CashGap): string {
  const amount = centsText(gap.missingCents < 0n ? -gap.missingCents : gap.missingCents);
  if (gapUnknown(gap)) {
    return `Deposits are missing from the trade history: the trades spent at least ${amount} more than it brought in. That counts as negative cash, so values ${gap.statementDate === null ? "" : `before ${gap.statementDate} `}are too low and no return can be computed. Import the deposits, or record the account's balance.`;
  }
  if (gap.missingCents > 0n) {
    return `${amount} of deposits are missing from the trade history: the ${gap.statementDate} balance holds that much more cash than the trades leave. The money is counted as there since ${gap.from}, so values and returns before ${gap.statementDate} are estimates. Import the deposits to correct them.`;
  }
  return `The trade history leaves ${amount} more cash than the ${gap.statementDate} balance: withdrawals may be missing. Values before ${gap.statementDate} may be too high, and the difference counts as a loss on that day.`;
}
