/**
 * `planWithdrawals(view, decision, assess, w)`: the plan's withdrawal order and the gross-up
 * (strategies-outputs-web §3.6, decisions 3, 7, 18 to 22; engine-and-returns §3.9; seams §2.3 steps
 * 4 and 5, C31, C33, C34, F4). The engine has taken the RMDs and the scheduled conversions; this
 * hook decides how much more leaves which account, and `assess` (the engine's) prices a candidate.
 *
 * `net(x)` = `fill(x, w)`, `assess(w)`, its `net` (the cash left after the year's tax and need);
 * `total` = everything the tiers hold; `TOL = CASH_TOL`.
 *
 * Target and accumulation years (`decision.gross` NaN):
 *
 * ```
 * h0 = net(0)                                  call 1
 * h0 ≥ −TOL:  w = 0                            income and RMDs cover the year; the loop saves the rest
 * hT = net(total)                              call 2
 * hT ≤ TOL:   w = fill(total)                  short (the loop records the shortfall) or exactly enough
 * otherwise   w = fill(solve(0, h0, total, hT))
 * ```
 *
 * Gross years (the rule sets the gross portfolio withdrawal; `need` is the floor):
 *
 * ```
 * wd = min(total, max(0, gross × f + lump − Σ rmd))   what the rule still releases after the RMDs
 * h1 = net(wd)                                 call 1
 * h1 ≥ −TOL or wd = total:  w = fill(wd)       the rule's withdrawal pays the floor (or nothing more exists)
 * hT = net(total)                              call 2
 * hT ≤ TOL:   w = fill(total)
 * otherwise   w = fill(solve(wd, h1, total, hT))   topped up to the floor
 * ```
 *
 * The order `bracket_fill` (Phase 5 optimizers.md §3.2) first finds how many pre-tax dollars `X`
 * still fit under the bracket's top, with those dollars withdrawn and nothing else:
 *
 * ```
 * h(x) = bracketTop − ORD_TAXABLE + UNUSED_DEDUCTION
 * h(0) ≤ 0: X = 0                              (its call is a target year's net(0))
 * x = h(0), or all the pre-tax money when that is less
 * h(x) ≥ 0 with all of it: X = x
 * (a, b) = (0, x), h(a) > 0 > h(b); at most BRACKET_CALLS evaluations, stopping at |h| ≤ 0.01:
 *     x = false position on h (Illinois halving; the midpoint outside (a, b))
 *     h(x) > 0: a = x, else b = x
 * cut short: X = a, the largest amount found under the top
 * ```
 *
 * The slope of the taxable income is above 1 where more income makes more of the benefits taxable
 * or the senior deduction smaller, so `h(0)` is at or past the top. Sales that follow can add a
 * little ordinary income, so the bracket is a target of the order, not a promise.
 *
 * **Income steps** (Phase 5 charges.md §7). The marketplace credit ends at a limit of annual income:
 * one dollar above it `net` falls by the whole remaining credit. Colorado's tax steps up at 300,000
 * of AGI and, for some people of 55 to 64, at 75,000 or 95,000. The credit also ends below the
 * poverty line, which a larger amount can cross downward when it sells at a loss. So `net(total) ≤
 * TOL` does not say that no smaller amount pays the year, and an amount found past a step may not be
 * the smallest.
 * `assess` reports the income left below each step (its room). With `x` the amount found so far
 * (`solve(lo, total)`, or `total` when even that is short), while a step lies between `lo` and `x`:
 *
 * ```
 * room = the smallest room of the steps still ahead of lo    (its zero is the first of them)
 * (a, b) = (lo, x), room(a) ≥ 0 > room(b)
 * at most CLIFF_CALLS times, until room(a) ≤ 0.01 or b − a ≤ TOL / 2:
 *     y = false position on room, aimed at 0.005 (Illinois halving; the midpoint outside (a, b))
 *     room(y) ≥ 0: a = y, else b = y
 * |net(a)| ≤ TOL:  w = fill(a)
 * net(a) > TOL:    w = fill(solve(lo, a))      the year is paid below the step
 * otherwise        lo = a, the step is behind, and on with the next one
 * ```
 *
 * No step pays the year below it: `w = fill(x)`. A year whose amount lies below every step costs no
 * extra call.
 *
 * An income can also rise over the poverty line and fall below it again before `x` (gains are sold
 * first, then losses). Where it is below the line at `lo` and at `x`, `findAboveLine` climbs toward
 * the most income between them, and stops at the first amount above the line: when that pays the
 * year, `w = fill(solve(lo, it))`, else `lo` moves there and the line is a step ahead of it. An income
 * that dips below the line and is above it again at `x` shows no step: that a smaller amount, before
 * the dip, pays the year can then be missed.
 *
 * When no amount pays the year, everything is taken, as without a limit. The hook returns whether the
 * year ended as this contract says; false only when the solver ran out of calls.
 *
 * In a target year with nothing to take (`total = 0`) the second evaluation would repeat the first
 * and is skipped. The hook makes at most `ASSESS_MAX_CALLS` calls of `assess`; if the solver has
 * not converged by then, `w` is the smallest amount found with `net ≥ 0` (F4) and the loop saves the
 * small surplus and flags the path.
 *
 * The planner is one record per thread (`createPlanWithdrawals`): the tiers, the solver state, the
 * probe `Assessment`, and the call's `assess` and `w`. Its arrays are reallocated only when the
 * account count changes (another run on the same thread). Nothing else allocates, and no double
 * crosses a call.
 */

import { CASH_TOL as CASH_TOL_ } from "../constants.js";
import { doubleFields } from "../doubleFields.js";
import { type AssessFn, type Assessment, type EngineHooks, ASSESS_MAX_CALLS as ASSESS_MAX_CALLS_, createAssessment } from "../hooks.js";
import { decideSpending } from "../strategies/decide.js";
import type { SpendDecision } from "../strategies/types.js";
import { CH as CH_ } from "../tax/charges/index.js";
import { TO as TO_ } from "../tax/layout.js";
import { SOLVE_DOUBLES as SOLVE_DOUBLES_, type SolveState, solve } from "./solve.js";
import { TIER as TIER_, type TierView, type WithdrawalTiers, buildTiers, createWithdrawalTiers, fillTiers, fillsBracket } from "./tiers.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const CASH_TOL = CASH_TOL_, ASSESS_MAX_CALLS = ASSESS_MAX_CALLS_, CH = CH_, TO = TO_, SOLVE_DOUBLES = SOLVE_DOUBLES_,
  TIER = TIER_;

/** What `planWithdrawalsWith` reads of the loop's `YearView`: the tiers' fields and the year's RMDs (a structural subset). */
export interface WithdrawalView extends TierView {
  /** Per account: the year's RMD (the period's amount). */
  readonly rmd: ArrayLike<number>;
  /** The year fraction f. */
  readonly yearFraction: number;
  /** The top of the order's bracket, the period's ordinary taxable income. */
  readonly bracketTop: number;
}

/** The planner's record: the solver state plus what `net` needs. */
export interface WithdrawalPlanner extends SolveState {
  tiers: WithdrawalTiers;
  readonly probe: Assessment;
  assess: AssessFn;
  w: Float64Array;
  /** The rule's released withdrawal of a gross year (`wd`), NaN in a target or accumulation year. */
  released: number;
  /** `bracket_fill`: `h` at the last amount evaluated. */
  bracketGap: number;
  /** The rooms below the income steps (`STEPS` slots each) at the last amount evaluated, at the last one that paid the year, at `lo` and at `hi`. */
  readonly rooms: Float64Array;
  readonly roomsPaid: Float64Array;
  readonly roomsLo: Float64Array;
  readonly roomsHi: Float64Array;
  /** 1 for a step that lies above `lo`. */
  readonly ahead: Uint8Array;
  /** The smallest room of the steps ahead, as `smallestRoom` leaves it. */
  room: number;
  /** The largest amount found below the next step, and its net. */
  xc: number;
  hxc: number;
}

/** The income steps: the marketplace credit's limit, the state's two (`CH.STATE_SS_ROOM`, `CH.STATE_ADDBACK_ROOM`) and the poverty line (`CH.POVERTY_ROOM`), which is crossed downward. */
const STEPS = 4;
const POVERTY = 3;

const NO_ASSESS: AssessFn = () => undefined;

/** A planner with room for `accountCount` accounts; `limit` caps the `assess` calls of a year (default `ASSESS_MAX_CALLS`). */
export function createWithdrawalPlanner(accountCount = 0, limit: number = ASSESS_MAX_CALLS): WithdrawalPlanner {
  const p: WithdrawalPlanner = {
    lo: 0,
    hlo: 0,
    hi: 0,
    hhi: 0,
    x: 0,
    hx: 0,
    calls: 0,
    limit,
    converged: 1,
    tiers: createWithdrawalTiers(accountCount),
    probe: createAssessment(),
    assess: NO_ASSESS,
    w: new Float64Array(0),
    released: Number.NaN,
    bracketGap: 0,
    rooms: new Float64Array(STEPS),
    roomsPaid: new Float64Array(STEPS),
    roomsLo: new Float64Array(STEPS),
    roomsHi: new Float64Array(STEPS),
    ahead: new Uint8Array(STEPS),
    room: 0,
    xc: 0,
    hxc: 0,
  };
  return doubleFields(p, [...SOLVE_DOUBLES, "released", "bracketGap", "room", "xc", "hxc"]);
}

/** `net(p.x)`: fill, assess, `p.hx = net`; counts the call. */
function netAt(p: WithdrawalPlanner): void {
  const tiers = p.tiers;
  tiers.amount = p.x;
  fillTiers(tiers, p.w);
  p.calls += 1;
  p.assess(p.w, p.probe);
  p.hx = p.probe.net;
  notePoint(p);
}

/** `netAt` at 0, without the tiers. */
function noWithdrawal(p: WithdrawalPlanner, view: WithdrawalView): void {
  for (let a = 0; a < view.accountCount; a++) p.w[a] = 0;
  p.calls += 1;
  p.assess(p.w, p.probe);
  p.hx = p.probe.net;
  notePoint(p);
}

/** The rooms of the last evaluation, kept too when its amount pays the year: the solver returns the last such amount. */
function notePoint(p: WithdrawalPlanner): void {
  const rooms = p.rooms;
  const paid = p.roomsPaid;
  const charges = p.probe.charges;
  rooms[0] = p.probe.cliffRoom;
  rooms[1] = charges[CH.STATE_SS_ROOM]!;
  rooms[2] = charges[CH.STATE_ADDBACK_ROOM]!;
  rooms[POVERTY] = charges[CH.POVERTY_ROOM]!;
  const pays = p.hx >= -CASH_TOL;
  for (let k = 0; k < STEPS; k++) paid[k] = pays ? rooms[k]! : paid[k]!;
}

/** The last evaluation's rooms are those of `p.lo`. */
function roomsToLo(p: WithdrawalPlanner): void {
  for (let k = 0; k < STEPS; k++) p.roomsLo[k] = p.rooms[k]!;
}

/** The smallest of `rooms` over the steps ahead, into `p.room`; with none ahead a room no search reads. */
function smallestRoom(p: WithdrawalPlanner, rooms: Float64Array): void {
  let room = 1e15;
  for (let k = 0; k < STEPS; k++) {
    const r = rooms[k]!;
    const smaller = p.ahead[k] === 1 && r < room;
    room = smaller ? r : room;
  }
  p.room = room;
}

/** The most evaluations spent on finding a step, the room aimed at and the room that is near enough, in dollars. */
const CLIFF_CALLS = 8;
const CLIFF_AIM = 0.005;
const CLIFF_NEAR = 0.01;

/**
 * The largest amount below the next income step in `[p.lo, p.hi]` into `p.xc` with its net in
 * `p.hxc`, and `p.lo`'s rooms moved there; the steps it reaches are no longer ahead (module
 * comment). Income is continuous and piecewise linear in the amount, and so is the smallest room, so
 * false position closes in quickly. The caller has left the smallest room at `p.hi`, below 0, in
 * `p.room` (`stepAhead`).
 */
function findStep(p: WithdrawalPlanner): void {
  let a = p.lo;
  let ha = p.hlo;
  let b = p.hi;
  const above = p.room;
  smallestRoom(p, p.roomsLo);
  let room = p.room;
  let ra = room - CLIFF_AIM;
  let rb = above - CLIFF_AIM;
  let side = 0;
  for (let k = 0; k < CLIFF_CALLS; k++) {
    if (room <= CLIFF_NEAR || b - a <= CASH_TOL / 2 || p.calls >= p.limit) break;
    const trial = a + ((b - a) * ra) / (ra - rb);
    const midpoint = (a + b) / 2;
    const inside = trial > a && trial < b;
    const x = inside ? trial : midpoint;
    p.x = x;
    netAt(p);
    smallestRoom(p, p.rooms);
    const r = p.room - CLIFF_AIM;
    const halfRa = ra / 2;
    const halfRb = rb / 2;
    if (p.room >= 0) {
      a = x;
      ha = p.hx;
      room = p.room;
      ra = r;
      rb = side === 1 ? halfRb : rb;
      side = 1;
      roomsToLo(p);
    } else {
      b = x;
      rb = r;
      ra = side === -1 ? halfRa : ra;
      side = -1;
    }
  }
  // The step is the one with the smallest room; one at the same income goes with it.
  const reached = room > CLIFF_NEAR ? room : CLIFF_NEAR;
  for (let j = 0; j < STEPS; j++) p.ahead[j] = p.ahead[j] === 1 && p.roomsLo[j]! > reached ? 1 : 0;
  p.xc = a;
  p.hxc = ha;
}

/**
 * Whether a step lies between `p.lo` and `p.hi`; the smallest room at `p.hi` into `p.room`. Asked
 * here and not at the start of `findStep`: most years have none, and a function that mostly returns
 * at its first lines stays unoptimized for most of a run, where every double it stores is boxed.
 */
function stepAhead(p: WithdrawalPlanner): boolean {
  smallestRoom(p, p.roomsHi);
  return p.room < 0;
}

/** The most evaluations spent on finding an income above the poverty line. */
const LINE_CALLS = 7;

/**
 * An amount in `(p.lo, p.hi)` whose income is above the poverty line into `p.x`, with its net in
 * `p.hx` and its rooms in `p.rooms`; false when none was found. The income there has at most one
 * peak in practice (module comment), so the larger part beside the best amount yet is halved.
 */
function findAboveLine(p: WithdrawalPlanner): boolean {
  let a = p.lo;
  let b = p.hi;
  let m = (a + b) / 2;
  p.x = m;
  if (p.calls >= p.limit) return false;
  netAt(p);
  let best = p.rooms[POVERTY]!;
  for (let k = 1; k < LINE_CALLS && best < 0 && p.calls < p.limit; k++) {
    const upper = (m + b) / 2;
    const lower = (a + m) / 2;
    const up = b - m > m - a;
    const y = up ? upper : lower;
    p.x = y;
    netAt(p);
    const room = p.rooms[POVERTY]!;
    const better = room > best;
    // The peak is beside the better of the two: the part beyond the other one goes.
    const below = up ? m : y;
    const above = up ? y : m;
    a = up === better ? below : a;
    b = up === better ? b : above;
    m = better ? y : m;
    best = better ? room : best;
  }
  return best >= 0;
}

/**
 * The year's amount into `p.x` once `p.lo` is known to leave it short (`p.hlo < −TOL`, its rooms in
 * `p.roomsLo`) and more than `p.lo` exists: the module comment from `hT` on.
 */
function fundAbove(p: WithdrawalPlanner): void {
  const total = p.tiers.total;
  for (let k = 0; k < STEPS; k++) p.ahead[k] = p.roomsLo[k]! >= 0 ? 1 : 0;
  p.x = total;
  netAt(p);
  p.hi = total;
  p.hhi = p.hx;
  for (let k = 0; k < STEPS; k++) p.roomsHi[k] = p.rooms[k]!;
  if (p.hx > CASH_TOL) {
    solve(p, netAt);
    for (let k = 0; k < STEPS; k++) p.roomsHi[k] = p.roomsPaid[k]!;
  }
  const found = p.x;
  p.hi = found;
  if (p.roomsLo[POVERTY]! < 0 && p.roomsHi[POVERTY]! < 0 && findAboveLine(p)) {
    if (p.hx >= -CASH_TOL) {
      if (p.hx <= CASH_TOL) return;
      p.hi = p.x;
      p.hhi = p.hx;
      solve(p, netAt);
      return;
    }
    p.lo = p.x;
    p.hlo = p.hx;
    roomsToLo(p);
    p.ahead[POVERTY] = 1;
  }
  while (stepAhead(p)) {
    findStep(p);
    if (p.hxc >= -CASH_TOL) {
      p.x = p.xc;
      if (p.hxc <= CASH_TOL) return;
      p.hi = p.xc;
      p.hhi = p.hxc;
      solve(p, netAt);
      return;
    }
    p.lo = p.xc;
    p.hlo = p.hxc;
  }
  p.x = found;
}

/** The most evaluations of the bracket search beside `h(0)`, and the distance from the top that is near enough, in dollars. */
const BRACKET_CALLS = 20;
const BRACKET_TOL = 0.01;

/** `h(p.x)` into `p.bracketGap`: `p.x` dollars from the penalty-free pre-tax accounts alone (the tiers are built with room 0, so they are position 5). */
function bracketGapAt(p: WithdrawalPlanner, view: WithdrawalView): void {
  const A = view.accountCount;
  const preTax = p.tiers.cap[TIER.ROTH_FREE]!;
  const ac = p.tiers.accountCap;
  const share = preTax > 0 ? p.x / preTax : 0;
  for (let a = 0; a < A; a++) p.w[a] = ac[TIER.ROTH_FREE * A + a]! * share;
  p.calls += 1;
  p.assess(p.w, p.probe);
  p.hx = p.probe.net;
  notePoint(p);
  const r = p.probe.taxResult;
  p.bracketGap = view.bracketTop - r[TO.ORD_TAXABLE]! + r[TO.UNUSED_DEDUCTION]!;
}

/**
 * `bracket_fill`'s room `X` into `tiers.bracketRoom` (module comment). Its first call is `net(0)`,
 * left in `p.hx` and `p.hlo` for the caller with its rooms in `p.roomsLo`; a target year that needs nothing stops there.
 */
function findBracketRoom(p: WithdrawalPlanner, view: WithdrawalView, targetYear: boolean): void {
  const tiers = p.tiers;
  tiers.bracketRoom = 0;
  buildTiers(view, tiers);
  const preTax = tiers.cap[TIER.ROTH_FREE]!;
  p.x = 0;
  bracketGapAt(p, view);
  p.hlo = p.hx;
  roomsToLo(p);
  let gap = p.bracketGap;
  if ((targetYear && p.hx >= -CASH_TOL) || !(gap > 0) || !(preTax > 0)) return;
  // `a` stays under the top and `b` past it. Every candidate is computed before the choice between them (solve.ts).
  let a = 0;
  let b = preTax;
  let hb = 0;
  let side = 0;
  let x = gap < preTax ? gap : preTax;
  for (let k = 0; k < BRACKET_CALLS && p.calls < p.limit; k++) {
    p.x = x;
    bracketGapAt(p, view);
    const h = p.bracketGap;
    const near = h <= BRACKET_TOL && h >= -BRACKET_TOL;
    if (near || (h > 0 && x >= preTax)) {
      a = x;
      break;
    }
    const halfGap = gap / 2;
    const halfHb = hb / 2;
    if (h > 0) {
      a = x;
      gap = h;
      hb = side === 1 ? halfHb : hb;
      side = 1;
    } else {
      b = x;
      hb = h;
      gap = side === -1 ? halfGap : gap;
      side = -1;
    }
    const width = b - a;
    if (width <= CASH_TOL / 2) break;
    // With nothing found past the top yet (`hb` = 0) the next trial is `b`, all the pre-tax money.
    const next = a + (width * gap) / (gap - hb);
    const midpoint = (a + b) / 2;
    const inside = next > a && next < b;
    x = inside ? next : hb < 0 ? midpoint : b;
  }
  tiers.bracketRoom = a;
}

/** The planner's form of `planWithdrawals`: the year's tiers, the contract of the module comment, `w` written; false when the solver ran out of calls. */
export function planWithdrawalsWith(p: WithdrawalPlanner, view: WithdrawalView, decision: Readonly<SpendDecision>, assess: AssessFn, w: Float64Array): boolean {
  if (p.tiers.accountCount !== view.accountCount) p.tiers = createWithdrawalTiers(view.accountCount);
  const tiers = p.tiers;
  p.assess = assess;
  p.w = w;
  p.calls = 0;
  p.converged = 1;
  const targetYear = Number.isNaN(decision.gross);
  const fills = fillsBracket(view);
  const tol = CASH_TOL;
  if (targetYear && !fills) {
    // net(0) needs no tiers: most years of a plan end here, and only the others build them.
    p.x = 0;
    p.released = Number.NaN;
    noWithdrawal(p, view);
    p.hlo = p.hx;
    roomsToLo(p);
    if (p.hlo >= -tol) {
      p.assess = NO_ASSESS;
      return true;
    }
  }
  if (fills) findBracketRoom(p, view, targetYear);
  buildTiers(view, tiers);
  const total = tiers.total;
  // Each branch leaves the amount in `p.x`: a local that starts from a literal 0 in one of them would be an object, one a call.
  if (targetYear) {
    p.released = Number.NaN;
    if (p.hlo >= -tol || !(total > 0)) p.x = 0;
    else {
      p.lo = 0;
      fundAbove(p);
    }
  } else {
    let rmd = 0;
    const r = view.rmd;
    for (let a = 0; a < view.accountCount; a++) rmd += r[a]!;
    const rule = decision.gross * view.yearFraction + decision.lump - rmd;
    const wd = rule > 0 ? (rule < total ? rule : total) : 0;
    p.released = wd;
    p.x = wd;
    netAt(p);
    const h1 = p.hx;
    if (!(h1 >= -tol || wd >= total)) {
      p.lo = wd;
      p.hlo = h1;
      roomsToLo(p);
      fundAbove(p);
    }
  }
  tiers.amount = p.x;
  fillTiers(tiers, w);
  p.assess = NO_ASSESS;
  return p.converged === 1;
}

/** The plan's order as an `EngineHooks["planWithdrawals"]`, with its own planner (one per thread). */
export function createPlanWithdrawals(limit: number = ASSESS_MAX_CALLS): EngineHooks["planWithdrawals"] {
  const planner = createWithdrawalPlanner(0, limit);
  return (view, decision, assess, w) => planWithdrawalsWith(planner, view, decision, assess, w);
}

/** The production hooks (engine-and-returns §4.3's default registry): the strategies' `decideSpending` and the plan's withdrawal order. One per thread. */
export function createEngineHooks(): EngineHooks {
  return { decideSpending, planWithdrawals: createPlanWithdrawals() };
}
