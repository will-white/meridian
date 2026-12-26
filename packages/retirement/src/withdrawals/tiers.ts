/**
 * The withdrawal orders' tiers: the default order (strategies-outputs-web §2.4, §3.5, decisions 18 to 20;
 * seams C33, C34, C35). After the engine has taken the RMDs and the scheduled conversions,
 * `available[a]` is what each account can still give; the year's withdrawals are taken through nine
 * tiers in order:
 *
 * | Tier | Source | Cap |
 * | --- | --- | --- |
 * | 1 | cash accounts, above the reserve | `max(0, Σ cash − cashReserve × cpi)` |
 * | 2 | HSAs of living owners, for the year's healthcare | `min(Σ HSA, healthcare × f)` |
 * | 3 | taxable accounts | their balances |
 * | 4 | pre-tax accounts whose penalty share is 0 (C33) | their balances |
 * | 5 | Roth, the free part (C34) | per person `min(Σ own Roth, rothFree[i])` |
 * | 6 | the cash reserve | the rest of the cash |
 * | 7 | pre-tax accounts whose penalty share is above 0 | their balances |
 * | 8 | Roth beyond the free part | the rest of each person's Roth |
 * | 9 | HSA beyond the year's healthcare | the rest of the HSAs |
 *
 * C33: an account's tier follows the tax area's penalty share, not an age: a pre-tax account with
 * `preTaxPenaltyShare[a] = 0` (59½ before the period, or a 401(k) after separating at 55) is in
 * tier 4, one with a share above 0 (a whole or partial early year) in tier 7, where `assess` charges
 * the partial additional tax. The Roth's free part is the tax area's `rothFreeAmount` (C34, the
 * view's `rothFree[i]`): the basis, plus the conversion layers when the early share is 0, plus the
 * earnings once the five-year clock is met as well; whatever is not free (earnings before the clock,
 * or the conversions and earnings of an early owner) is tier 8 for every owner. An HSA's tier does
 * not depend on its owner's age: up to the year's qualified medical spending it is tier 2 (never
 * taxed), beyond it tier 9, where `assess` adds the 20% for the share of the period before 65.
 * C35: the healthcare cap is the view's `qualifiedMedical`, the same dollars `assess` shares over the
 * HSA withdrawals: the entered healthcare (`SpendDecision.healthcare × f`) whether or not it is
 * included in base spending, and with it the year's IRMAA surcharge (charges.md §2.1). Medicare
 * costs (that surcharge and the entered cost on Medicare) are qualified only for an HSA whose owner
 * is 65 (Publication 969, "Insurance premiums"): in a year when one of two living people is,
 * `qualifiedMedical` leaves them out and `medicareMedical` holds them for `medicareOwner`, whose
 * HSAs pay them first.
 *
 * **The two other orders** (Phase 5 optimizers.md §3.2) put the same parts in other positions; the
 * arrays hold positions, of which `TIER` names the default order's content:
 *
 * | Position | `proportional` | `bracket_fill` (drawdown years; `default` before) |
 * | --- | --- | --- |
 * | 1 | cash above the reserve | HSA for medical |
 * | 2 | HSA for medical | pre-tax without penalty, up to `bracketRoom` |
 * | 3 | taxable, pre-tax without penalty and free Roth together | cash above the reserve and taxable |
 * | 4 | empty | free Roth |
 * | 5 | empty | the rest of pre-tax without penalty |
 * | 6 to 9 | as the default order | as the default order |
 *
 * An account split between positions 2 and 5 gives the share `bracketRoom ÷ Σ pre-tax` of its
 * balance to position 2. RMDs have left before the tiers in every order, and penalties come last.
 *
 * Within a tier each account's cap is its share of the tier's cap in proportion to its `available`
 * (tiers 1 and 6 split each cash account in the same proportion, tiers 2 and 9 each HSA, tiers 5 and
 * 8 each Roth account of a person), so the accounts of a tier are drawn pro rata to what each can
 * still supply (decision 19). `fill(x)` takes `x` dollars through the tiers in order: the tiers
 * before the one `x` ends in are taken whole, that one in proportion to its accounts' caps. It is
 * continuous and non-decreasing in every account, which is all the solver needs.
 *
 * Nothing here allocates outside `createWithdrawalTiers`, and no double crosses a call: the amount
 * `fillTiers` takes is the record's `amount` field (engine-and-returns §4.3).
 */

import { doubleFields } from "../doubleFields.js";
import { TREATMENT as TREATMENT_ } from "../prepare.js";
import { ORDER as ORDER_, type OrderIndex } from "../strategies/prepare.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const TREATMENT = TREATMENT_, ORDER = ORDER_;

/** Tier indices, in the order of the table above (index = tier number − 1). */
export const TIER = {
  CASH: 0,
  HSA_MEDICAL: 1,
  TAXABLE: 2,
  PRE_TAX: 3,
  ROTH_FREE: 4,
  CASH_RESERVE: 5,
  PRE_TAX_EARLY: 6,
  ROTH_REST: 7,
  HSA_REST: 8,
} as const;
export const TIER_COUNT = 9;

/** What `buildTiers` reads of the loop's `YearView` (a structural subset, so a test can pass a hand-made view). */
export interface TierView {
  readonly accountCount: number;
  /** Per account: `TREATMENT` index and owner (0, 1, −1 joint). */
  readonly treatment: ArrayLike<number>;
  readonly owner: ArrayLike<number>;
  /** Per account: what is left after the RMDs and conversions (dollars, the period's). */
  readonly available: ArrayLike<number>;
  /** Per account: the share of a pre-tax withdrawal that carries the 10% additional tax (seams C33). */
  readonly preTaxPenaltyShare: ArrayLike<number>;
  /** Per person: what can leave the person's Roth accounts with no tax and no penalty (seams C34). */
  readonly rothFree: ArrayLike<number>;
  /** Per person: alive this year. */
  readonly alive: ArrayLike<number>;
  /** 0 accumulation, 1 drawdown. */
  readonly phase: 0 | 1;
  /** Price level at the start of the year (today = 1). */
  readonly cpi: number;
  /** The period's qualified medical spending (dollars). */
  readonly qualifiedMedical: number;
  /** The period's Medicare costs that only the HSAs of person `medicareOwner` pay untaxed (dollars); 0 and −1 unless one living person is 65 and the other is not. */
  readonly medicareMedical: number;
  readonly medicareOwner: number;
  /** The cash reserve in today's dollars and the order (`StrategyTables`). */
  readonly strategies: { readonly cashReserve: number; readonly orderPolicy: OrderIndex };
}

/** The year's tiers, rebuilt every year into arrays allocated once per thread. Money is dollars. */
export interface WithdrawalTiers {
  readonly accountCount: number;
  /** The cap of each tier (`TIER_COUNT`): the sum of its accounts' caps. */
  readonly cap: Float64Array;
  /** The cap of account `a` in tier `k`, at `k × accountCount + a`. */
  readonly accountCap: Float64Array;
  /** Σ `cap`: everything the order can take this year (= Σ `available`). */
  total: number;
  /** The amount `fillTiers` takes through the order. */
  amount: number;
  /** `bracket_fill`: the pre-tax dollars that still fit under the bracket's top (set before `buildTiers`; plan.ts). */
  bracketRoom: number;
}

export function createWithdrawalTiers(accountCount: number): WithdrawalTiers {
  const tiers: WithdrawalTiers = {
    accountCount,
    cap: new Float64Array(TIER_COUNT),
    accountCap: new Float64Array(TIER_COUNT * accountCount),
    total: 0,
    amount: 0,
    bracketRoom: 0,
  };
  return doubleFields(tiers, ["total", "amount", "bracketRoom"]);
}

const CASH = TREATMENT.cash;
const HSA = TREATMENT.hsa;
const TAXABLE = TREATMENT.taxable;
const PRE_TAX = TREATMENT.pre_tax;
const ROTH = TREATMENT.roth;

/** Whether this year's order is `bracket_fill`: only in drawdown; before it the default order serves. */
export function fillsBracket(view: TierView): boolean {
  return view.strategies.orderPolicy === ORDER.bracket_fill && view.phase === 1;
}

/** `proportional`: position 3 holds the taxable, penalty-free pre-tax and free Roth money. */
function poolProportional(ac: Float64Array, A: number): void {
  for (let a = 0; a < A; a++) {
    ac[TIER.TAXABLE * A + a] = ac[TIER.TAXABLE * A + a]! + ac[TIER.PRE_TAX * A + a]! + ac[TIER.ROTH_FREE * A + a]!;
    ac[TIER.PRE_TAX * A + a] = 0;
    ac[TIER.ROTH_FREE * A + a] = 0;
  }
}

/** `bracket_fill`: positions 1 to 5 of the module comment, `room` dollars of pre-tax money in the second. */
function fillBracketFirst(ac: Float64Array, A: number, tiers: WithdrawalTiers): void {
  let preTax = 0;
  for (let a = 0; a < A; a++) preTax += ac[TIER.PRE_TAX * A + a]!;
  const room = tiers.bracketRoom;
  const kept = room > 0 ? (room < preTax ? room : preTax) : 0;
  for (let a = 0; a < A; a++) {
    const cash = ac[a]!;
    const medical = ac[A + a]!;
    const taxable = ac[2 * A + a]!;
    const x = ac[3 * A + a]!;
    const rothFree = ac[4 * A + a]!;
    const share = preTax > 0 ? (kept * x) / preTax : 0;
    const first = share < x ? share : x;
    ac[a] = medical;
    ac[A + a] = first;
    ac[2 * A + a] = cash + taxable;
    ac[3 * A + a] = rothFree;
    ac[4 * A + a] = x - first;
  }
}

/**
 * Builds the year's tiers from the view, in the plan's order; `bracket_fill` reads
 * `tiers.bracketRoom`. An account with nothing available is in no tier.
 */
export function buildTiers(view: TierView, tiers: WithdrawalTiers): void {
  const A = view.accountCount;
  const cap = tiers.cap;
  const ac = tiers.accountCap;
  for (let k = 0; k < TIER_COUNT; k++) cap[k] = 0;
  for (let k = 0; k < TIER_COUNT * A; k++) ac[k] = 0;
  const available = view.available;
  const treatment = view.treatment;
  const owner = view.owner;
  const alive = view.alive;

  // The sums the shared tiers are split by.
  let cash = 0;
  let hsa = 0;
  let hsaOlder = 0;
  let roth0 = 0;
  let roth1 = 0;
  for (let a = 0; a < A; a++) {
    const x = available[a]!;
    if (!(x > 0)) continue;
    const tr = treatment[a]!;
    if (tr === CASH) cash += x;
    else if (tr === HSA) {
      if (alive[owner[a]!] === 1) {
        hsa += x;
        hsaOlder += owner[a] === view.medicareOwner ? x : 0;
      }
    } else if (tr === ROTH) {
      if (owner[a] === 0) roth0 += x;
      else if (owner[a] === 1) roth1 += x;
    }
  }
  const reserve = view.strategies.cashReserve * view.cpi;
  const cashFree = cash > reserve ? cash - reserve : 0;
  const medical = view.qualifiedMedical;
  // The older owner's HSAs pay the Medicare costs first; what is left of them shares the rest.
  const medicare = view.medicareMedical < hsaOlder ? view.medicareMedical : hsaOlder;
  const hsaLeft = hsa - medicare;
  const hsaMedical = medical > 0 ? (hsaLeft < medical ? hsaLeft : medical) : 0;
  const rothFree = view.rothFree;
  const f0 = roth0 > 0 ? rothFree[0]! : 0;
  const free0 = f0 > 0 ? (f0 < roth0 ? f0 : roth0) : 0;
  const f1 = roth1 > 0 ? rothFree[1]! : 0;
  const free1 = f1 > 0 ? (f1 < roth1 ? f1 : roth1) : 0;

  for (let a = 0; a < A; a++) {
    const x = available[a]!;
    if (!(x > 0)) continue;
    const tr = treatment[a]!;
    if (tr === CASH) {
      let c = (cashFree * x) / cash;
      if (c > x) c = x;
      ac[TIER.CASH * A + a] = c;
      ac[TIER.CASH_RESERVE * A + a] = x - c;
    } else if (tr === HSA) {
      let c = 0;
      if (alive[owner[a]!] === 1) {
        const first = medicare > 0 && owner[a] === view.medicareOwner ? (medicare * x) / hsaOlder : 0;
        c = hsaLeft > 0 ? first + (hsaMedical * (x - first)) / hsaLeft : first;
        if (c > x) c = x;
      }
      ac[TIER.HSA_MEDICAL * A + a] = c;
      ac[TIER.HSA_REST * A + a] = x - c;
    } else if (tr === TAXABLE) {
      ac[TIER.TAXABLE * A + a] = x;
    } else if (tr === PRE_TAX) {
      ac[(view.preTaxPenaltyShare[a]! > 0 ? TIER.PRE_TAX_EARLY : TIER.PRE_TAX) * A + a] = x;
    } else if (tr === ROTH) {
      const o = owner[a];
      let c = o === 0 ? (free0 * x) / roth0 : o === 1 ? (free1 * x) / roth1 : 0;
      if (c > x) c = x;
      ac[TIER.ROTH_FREE * A + a] = c;
      ac[TIER.ROTH_REST * A + a] = x - c;
    }
  }

  if (view.strategies.orderPolicy === ORDER.proportional) poolProportional(ac, A);
  else if (fillsBracket(view)) fillBracketFirst(ac, A, tiers);

  let total = 0;
  for (let k = 0; k < TIER_COUNT; k++) {
    let s = 0;
    for (let a = 0; a < A; a++) s += ac[k * A + a]!;
    cap[k] = s;
    total += s;
  }
  tiers.total = total;
}

/**
 * `fill(x)` with the amount in `tiers.amount`: writes every `w[a]` (dollars). Tiers are taken whole
 * while the amount lasts; the tier it ends in gives each of its accounts `accountCap × rest / cap`.
 * An amount at or above `total` takes everything; at or below 0 nothing.
 */
export function fillTiers(tiers: WithdrawalTiers, w: Float64Array): void {
  const A = tiers.accountCount;
  const cap = tiers.cap;
  const ac = tiers.accountCap;
  for (let a = 0; a < A; a++) w[a] = 0;
  let left = tiers.amount;
  for (let k = 0; k < TIER_COUNT && left > 0; k++) {
    const c = cap[k]!;
    if (!(c > 0)) continue;
    const o = k * A;
    if (left >= c) {
      for (let a = 0; a < A; a++) w[a] = w[a]! + ac[o + a]!;
      left -= c;
    } else {
      const share = left / c;
      for (let a = 0; a < A; a++) w[a] = w[a]! + ac[o + a]! * share;
      left = 0;
    }
  }
}

/** `fill(x, w)`: `x` dollars through the tiers in order (sets `tiers.amount`). */
export function fill(tiers: WithdrawalTiers, x: number, w: Float64Array): void {
  tiers.amount = x;
  fillTiers(tiers, w);
}
