# Phase 5: optimizers, solvers, sensitivity and scenario comparison

Area design for the decision side of planner v2. Precedence: the spec, then the phase plan, then this file. It builds on `docs/design/phase-4/seams.md` §7 (F4 to F13), on the engine in `packages/retirement/src`, and on `docs/design/phase-5/charges.md` (IRMAA, ACA, state tax behind `Assessment.otherCharges`). Nothing here is built.

Notation: `y` calendar year, `t = y − startYear`, `f` the year fraction, `N` paths, "real" = today's dollars. Engine money is float64 dollars; stored money is integer cents as strings; stored documents hold no floats and no nulls.

## 1. Decisions

| # | Decision | Reason |
| --- | --- | --- |
| P1 | One "study" = one question about one scenario: `withdrawal_order`, `roth_conversion`, `claiming`, `safe_spending`, `earliest_retirement`, `sensitivity`. One job type `retirement.study`, one table `plan_study` | F6. A study is many small runs in one pool, not many `sim_run` rows |
| P2 | Every candidate of a study runs on the same seed and path indices (common random numbers), and every comparison is paired by path | T42 already guarantees it. Measured in §10.1: the standard error of a difference falls from 26,600 to 290 dollars |
| P3 | Work is budgeted in paths, never in seconds. A time limit fails the study; it never shortens the search | Otherwise the answer would depend on the machine |
| P4 | The winner and the naive plan are scored again on fresh paths (another seed). Only the fresh numbers are headline figures and only they decide the verdict | Winner's curse |
| P5 | Candidates are plan *rules* evaluated in the year loop (fill to a bracket top), not schedules of amounts fixed today. Level yearly amounts are candidates too | A rule adapts to each path. Level amounts won one test household (§10.1), so both must be searched |
| P6 | "Best for wealth" may not come with a distinguishable fall in success. Such a candidate is shown, marked, and never recommended | Filling the 12% bracket gained 133,546 on average and failed 24 more futures in 5,000 (§10.1) |
| P7 | After-tax ending wealth taxes what heirs would owe: pre-tax and HSA at one stated rate, nothing on taxable, cash and Roth (§2) | The plan always ends at the last death |
| P8 | When the naive plan wins or ties, the study says so and gives the reason in figures. That is a successful study | The spec's gate |
| P9 | A result is applied by saving it as a new scenario. A study never edits a plan | Audit, and the owner's choice stays explicit |
| P10 | Order names: `default` stays "taxable first". Its behaviour and stored form do not change | v1 inputs and digests stay valid |

## 2. What is measured

### 2.1 Per path

Read at the end of the last plan year (`ps.endIdx`, the last death), with `c = cpi[endIdx + 1]`:

```
free_k     = (Σ cash + Σ taxable + Σ roth) / c
deferred_k = (Σ pre_tax + Σ hsa) / c
ATW_k      = free_k + (1 − h) × deferred_k          h = settings.wealth.heirTaxBp / 10000
endReal_k  = free_k + deferred_k                    unchanged v1 figure
```

`ATW` is **after-tax ending wealth**, in today's dollars. Its assumptions, each stated on the page:

- The taxable accounts count at full value. Their basis becomes the market value at death, so an heir who sells at once owes nothing (Publication 551, "Inherited Property": "The FMV of the property at the date of the individual's death").
- A traditional balance is income to the beneficiary when withdrawn (Publication 590-B, distributions to beneficiaries; Publication 559, "Income in respect of a decedent").
- An HSA left to someone other than a spouse is taxable at its market value in the year of death (Publication 969, "Death of HSA Holder").
- Roth money is tax-free to heirs when the five-year clock is met (Publication 590-B). A clock not met at the last death would tax earnings; ignored, and listed in `NOT_MODELLED` as `roth_heir_clock`.
- `h` covers the heirs' federal and state tax together. Default 2200 bp. This is an assumption, not a sourced figure. Estate tax is not modelled.
- Bill interest of the last year, taxed next year in the loop, and any IRMAA for the two years after the last death are not charged.
- A path that ran out has `ATW = 0` or what is left. It is not dropped.

Because `ATW` is linear in `h`, the study stores the means of `free` and `deferred` and reports the **break-even heir rate** between two candidates A and B:

```
Δfree = mean(free_B − free_A),  Δdef = mean(deferred_B − deferred_A)
h* = 1 + Δfree / Δdef           when Δdef ≠ 0
```

With `Δdef < 0` (B converts), B is better for every `h > h*`. `h* ≤ 0` reads "better at any heir tax rate", `h* ≥ 1` "never better". It moves the scoring, not the search: another `h` could pick another candidate.

Other per-path figures: `success_k` (v1's definition), `spend_k = ps.spendReal`, `fed_k = ps.taxesReal`, `charges_k` (`IRMAA_REAL + ACA_NET_REAL + STATE_TAX_REAL`, charges.md §10.2), `irmaa_k`.

**Lifetime after-tax income** (the spec's score for claiming) is `LTI_k = spend_k + ATW_k`: everything the household spent after tax plus everything it left after tax. Summing only benefits minus tax would ignore that an early benefit leaves the portfolio invested. Lifetime Social Security (real) is shown as its own column.

### 2.2 Per candidate and per pair

All sums run in path order in float64 dollars and are rounded to cents once, at the end (`units.ts`).

```
S       = Σ success_k                              success count
mean, p10, p50 of the objective                    percentiles by percentileIndex
pair (A, B): won  = #{A fails, B succeeds}, lost = #{A succeeds, B fails}
             d_k  = X_B,k − X_A,k;  D = Σ d_k / N;  se = sqrt((Σ d_k² − N D²) / (N (N − 1)))
             Dmed = the 50th percentile of d_k;  betterBp = truncDiv(10000 × #{d_k > 0}, N)
```

Two tests, both in the new pure file `packages/shared/src/retirement/paired.ts` (the comparison service uses them too). `shared` cannot import the engine, so `paired.ts` holds `Z95` and `TIE_Z` as literals and an engine test asserts that they equal `WILSON_Z` and `invNorm(0.995)`:

- **Success** (McNemar with continuity correction): distinguishable when `won + lost > 0` and `(max(|won − lost| − 1, 0))² > Z² (won + lost)`, with `Z = Z95` (1.959963984540054).
- **Money**: distinguishable when `|D| > z × se`. `z = Z95` for winner against naive on fresh paths; `z = TIE_Z = 2.5758293035489` (`invNorm(0.995)`, asserted by a test) between candidates during the search, where many pairs are looked at.

Two candidates are also a **practical tie** when `|D| < 0.1%` of the naive plan's mean objective (`MATERIAL_BP = 10`). With paired paths a few hundred dollars can be statistically real and still not worth a change.

With the historical and fixed models and fixed life expectancy there is no sampling: `se` is not computed, every start year has been run, and the text reads "in 41 of 69 start years" instead of an interval. Overlapping start years are not independent, and the page says so.

### 2.3 Selection

`pickWinner(candidates, objective)`; the list order is naive, the current plan, then simpler before more complex.

1. Objective `after_tax_wealth` or `lifetime_income`: a candidate is **eligible** unless its success is distinguishably below the naive plan's (P6). Objective `success`: all are eligible.
2. Leader = highest mean (or highest `S`). For `success`, equal counts are ordered by mean `ATW`, then list order.
3. Tie set = eligible candidates not distinguishable from the leader, or a practical tie with it. For `success` only McNemar applies.
4. Winner: for money objectives, the first of the tie set in list order. For `success`, the tie-set member with the highest mean `ATW`, unless the naive plan is itself in the tie set; then the naive plan.

The full tie set is shown: "these are the same as far as this simulation can tell".

### 2.4 Verdict

From the fresh paths only, winner W against naive V:

| Verdict | When |
| --- | --- |
| `beats_naive` | Money: `D > Z se`, `Dmed > 0`, success not distinguishably lower. Success: distinguishable with `won > lost` |
| `mixed` | Money: `D > Z se` but `Dmed ≤ 0`: a few very good futures carry the average |
| `not_confirmed` | It led in the search and is not distinguishable on fresh paths, or its success now falls distinguishably |
| `naive_best` | The winner is the naive plan |

*Changed since:* a winner that ends `not_confirmed` makes way for up to two reserve choices, each checked on fresh paths of its own with `z = RESERVE_Z = invNorm(0.9975)` in place of `Z`; see `docs/improvements.md`, "Combined retirement study", 3. The seed of check `n` (0, 1, 2) is `(seed XOR 0x80000000 XOR n × 2^28) >>> 0`.

`explain(study)` adds reason codes, each with its numbers:

| Code | Condition |
| --- | --- |
| `no_pre_tax` / `no_window` | No pre-tax money, or no year in the conversion window |
| `heir_rate_below_break_even` | The best converting candidate has `h < h*` against naive |
| `success_falls` | The best candidate by mean is ineligible under P6: `won`, `lost` |
| `tax_from_pre_tax` | Taxable and cash together cannot pay the conversion tax: conversions paid from pre-tax money in more than half of the converting path-years |
| `charges_eat_it` | Naive has lower federal tax plus charges although it has higher federal tax |
| `within_noise` | The leader is in the tie set of naive |
| `already_best` | The current plan equals the winner |

## 3. Engine additions

### 3.1 Settings (`RunSettings` v2, one version bump shared with charges.md §9.2)

```ts
withdrawalOrder: z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default"), cashReserveCents: PlanCents.default("0") }).strict(),
  z.object({ kind: z.literal("proportional"), cashReserveCents: PlanCents.default("0") }).strict(),
  z.object({ kind: z.literal("bracket_fill"), bracket: BracketIndex, cashReserveCents: PlanCents.default("0") }).strict(),
]),
conversions: z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("schedule") }).strict(),            // v1: SimInput.rothConversions
  z.object({ kind: z.literal("fill"),
    bracket: BracketIndex.optional(),                            // top of this bracket
    irmaaTier: z.number().int().min(0).max(3).optional(),        // stay in this tier (0 = no surcharge)
    underAcaLimit: z.boolean().default(false),                   // stay under the 400% limit
    shareBp: bp(1000, 10000).default(10000),                     // of the room
    window: ConversionWindow }).strict()
    .refine((c) => c.bracket !== undefined || c.irmaaTier !== undefined, "a fill needs a ceiling"),
  z.object({ kind: z.literal("level"), annualCents: PlanCents, window: ConversionWindow }).strict(),   // today's dollars
]).default({ kind: "schedule" }),
returnShift: z.object({ stocksBp: bp(-1000, 1000), bondsBp: bp(-1000, 1000), billsBp: bp(-1000, 1000) }).strict().optional(),
wealth: z.object({ heirTaxBp: bp(0, 6000).default(2200) }).strict().default({}),
```

`BracketIndex = z.number().int().min(0).max(5)`: the position in the ordinary schedule (0 = the first rate). The UI labels it with the rate in the plan's rule set, so a law-change rule set that turns 12% into 15% keeps meaning "the second bracket". The spec's 12%, 22% and 24% are 1, 2 and 3.

`ConversionWindow = { fromYear?: PlanYear, lastAge?: int 50..90 }`. Defaults: from the first drawdown year (from `startYear + 1` when that year is a partial first year, because of the `first_year_lump` overstatement), and per person up to and including the year before the person's first RMD year (`rmdStartAge − 1`; the engine has it in `run.rmdStartAge`).

`WithdrawalOrderConfig` stays in `strategy.ts`. `upgradeRunSettings` v1 → v2: `conversions: { kind: "schedule" }`, no `returnShift`, `wealth: { heirTaxBp: 2200 }`. The resolver adds R5's synthetic Roth account for **each** living person with a pre-tax account when `conversions.kind ≠ "schedule"`, and reports `conversions_both` (warning) when a fill or level rule is set while the profile also has a schedule: the rule wins and the schedule is dropped from `SimInput.rothConversions`.

### 3.2 Withdrawal orders (`withdrawals/tiers.ts`, `plan.ts`)

`fillTiers` is positional, so a policy only changes what `buildTiers` puts in the nine positions. `StrategyTables` gains `orderPolicy` (0, 1, 2) and `orderBracket`. The hook has no access to the tax table, so `YearView` gains `bracketTop` (the period's `top` below, `+Infinity` never occurs because `BracketIndex` ends at 5), written by the loop in `yearSpending`. An account split between positions 2 and 5 gets the share `X ÷ Σ pre-tax` of its balance in position 2, the rest in 5.

| Position | `default` | `proportional` | `bracket_fill` |
| --- | --- | --- | --- |
| 1 | cash above the reserve | same | HSA for medical |
| 2 | HSA for medical | same | pre-tax, no penalty, up to `X` |
| 3 | taxable | taxable + pre-tax (no penalty) + free Roth, pro rata to `available` | cash above the reserve + taxable |
| 4 | pre-tax, no penalty | empty | free Roth |
| 5 | free Roth | empty | the rest of pre-tax, no penalty |
| 6 to 9 | reserve, early pre-tax, other Roth, other HSA | same | same |

RMDs have left before the tiers in every policy.

`X` (bracket room), drawdown years only; in accumulation years `bracket_fill` behaves as `default`. Let `top = TR.THR0 + bracket + 1` of the year's record × `f`, and

```
h(x) = top − TO.ORD_TAXABLE + TO.UNUSED_DEDUCTION    with x dollars from the pre-tax accounts and nothing else
```

`h(0) ≤ 0`: `X = 0`. Otherwise start at `x = h(0)` and take at most three secant steps (*since engine 2.0.2: false position between the last amount under the top and the first past it, until within a cent, at most 20 evaluations; cut short, the amount under the top*) (slope below 0.2 is taken as 1; `x` clamped to the tier), stopping at `|h| ≤ 1`. The slope is above 1 only where more income makes more of the benefits taxable. These calls count in the planner's `p.calls`, so the solver keeps the rest of the 24. Later taxable sales can make a little more of the benefits taxable, so the bracket can be passed slightly; the bracket is a target of the order, not a promise. `ASSESS_MAX_CALLS` stays 24 (built: 48, since the fix round 100, see `docs/phase-5-plan.md` §7; most seen in the prototype: 10 for `default`, 3 more for `bracket_fill`; with the cliff search see charges.md §7.2 for when to raise it).

Both policies reuse `planWithdrawalsWith` and so the cliff search and the boolean return of charges.md §7.

### 3.3 Conversions in the loop (`src/conversions.ts`, called from `runYear`)

Today `forcedFlows` fixes conversions before the withdrawals. A `level` rule needs nothing more: `compileConversions` expands it to `real[i × Y + t]` rows (older person first, capped by `room` in the loop as now), and the shared cap of a two-person level amount is handled by the function below. A `fill` depends on the withdrawals, which depend on the conversion's tax. New step after `prepareAssessYear`:

```
fillConversions(ps, t):                              only drawdown years with a person alive in the window
  snapshot ps.roth
  pass(c): restore ps.roth; clear convOut, convIn
           hand c to persons in order (earliest RMD year first, tie p1), each up to Σ(value − rmd) of their pre-tax
           addRothConversionFrom; yearAvailable; prepareAssessYear; w = 0; ps.calls = 0
           planWithdrawals; assessInto(record)
           cc = what was really converted
  pass(0); keep pen0 = PEN10 + PEN20, short0 = record.net < −CASH_TOL
  room(c) = min over the ceilings set:
     bracket:     top − ORD_TAXABLE + UNUSED_DEDUCTION
     irmaaTier k: CT[(10 or 15 by ps.status) + k] × f − MAGI_IRMAA       only if someone alive in y is due Medicare by December of y + 2
     aca:         record.cliffRoom × f                                   CLIFF_NONE when no credit is at stake
     and −1 when PEN10 + PEN20 > pen0 + CASH_TOL, or the year became short and was not (short0)
  target(c) = room(c) − (1 − share) × room(0)
  tol = 100 × cpi[t]
  target(0) ≤ tol: done, no conversion
  c = target(0); lo = 0; hi = ∞
  up to 6 passes:
     pass(c); g = target
     g ≥ 0: lo = cc, stop when g ≤ tol or cc < c (everything was converted)
     g < 0: hi = min(hi, cc)
     next c = cc + (g − tol / 2) / slope of the last two points, when slope > 0.3 and it lies in (lo, hi)
              else the midpoint (hi known) or lo + g(lo)
  if the state is not that of lo: pass(lo)
```

- **Contract:** the result is the largest amount *tried* with every ceiling kept. It never passes a ceiling and may stay under one. Nothing asserts that `room` is monotone (F4's rule for the gross-up, repeated here).
- **The tax is paid by the withdrawal order**: cash, then taxable, then pre-tax. A year in which the conversion would push a withdrawal into a penalty tier converts less, or nothing.
- **Tolerance.** At most 100 real dollars below the ceiling when it converges. Prototype: 2.8 to 4.2 passes in a year of the window; fewer than 3% of those years stopped after six passes with a safe smaller amount. Those years count in a new path warning `conversion_fill_short`, reported and never an error.
- **Who is due Medicare** comes from `medicareFrom` in a table made by `prepare`, never from the path's future deaths: a rule may not know them.
- **IRMAA uses year `y`'s thresholds.** Year `y + 2`'s, which will judge this income, are not known in `y`; reading the path's future inflation would be cheating. Thresholds rise with prices, so this is normally the cautious side. A run of falling prices can still cross one.
- `yearWithdrawals` afterwards runs as today and repeats the last pass's solve. Do not special-case it: the record call must be the loop's own.
- No allocation, no double across a call: the scalars live in one `doubleFields` record on `PathState`. Extend `zero GC` and `determinism` tests with a fill plan.
- Year 0 with `f < 1`: `ORD_TAXABLE`, the bracket top and the IRMAA threshold are the period's (× `f`); the default window avoids it.

### 3.4 `returnShift` (F12)

Phase 4 specified this option but did not build it: nothing in `packages/retirement/src` reads it. In `compileReturnModel`, wrap `fill`:

```
growth[t × 3 + j] = max(0, growth[t × 3 + j] + f_t × shift_j)
billsFull[t]      = billsFull[t] + shift_bills          full-year rate, so next year's taxable bond interest follows
```

`inflationFull`, `priceFactor` and `billRef0` do not move, so ±1% is a change of real returns. Absent means the wrapper is not installed (digests T41 unchanged).

### 3.5 After-tax wealth, series, summary

`PATH_SCALAR.END_DEFERRED_REAL`, written in `endYear` like `END_REAL`; one `SimRunSeriesKind` more, `ending_deferred_real_cents` (`i64le`). `SimSummary` v2 gains `endingAfterTaxReal: { p10, p50, p90, mean }` and `heirTaxBp`. `free = endReal − deferred`.

### 3.6 Scoring without year arrays (`src/score.ts`, `src/node/pool.ts`)

`pool.run` carries fan arrays and an aggregation of 0.1 to 0.2 s per 10,000 paths. A study needs neither:

```ts
export interface PathScores {            // columns for paths [from, to)
  readonly from: number; readonly to: number;
  readonly success: Uint8Array;
  readonly free: Float64Array; readonly deferred: Float64Array;
  readonly spend: Float64Array; readonly federalTax: Float64Array;
  readonly charges: Float64Array; readonly irmaa: Float64Array; readonly socialSecurity: Float64Array;
  readonly convertedReal: Float64Array;
  readonly convertingYears: Uint16Array; readonly taxFromPreTaxYears: Uint16Array;
}
SimPool.score(input: SimInput, range: { from: number; to: number }, opts?: RunOptions): Promise<PathScores>;
```

Same threads, `ChunkMessage`s and rules as `run` (`InitMessage` gains `mode: "run" | "score"`). `range` works because path `k` depends only on `(input, k)`: 2,000 screening paths are kept and extended to 10,000, never recomputed. For the historical model the only valid range is all paths, since its count comes from the cohorts.

A test asserts `score` equals `run` column by column (`success`, `endReal`, taxes, spending) bit for bit.

`PlannerEnv` for the worker: move `realPlannerEnv()` from `apps/api/src/planner.ts` to `packages/retirement/src/plannerEnv.ts` and import it in both apps, so the worker can call `resolvePlan` with the same facts.

## 4. The study driver

`packages/retirement/src/studies/`: `types.ts`, `stats.ts` (uses shared `paired.ts`), `candidates.ts`, `driver.ts` (stages, selection, verdict), one file per kind. Pure except for an injected scorer:

```ts
export interface StudyDeps {
  score(input: SimInput, range: { from: number; to: number }): Promise<PathScores>;
  /** Re-resolves the frozen document with a patch and settings (conversions, claiming, retirement age); pure. */
  resolve(patch: Record<string, unknown>, settings?: RunSettings): ResolveResult;
  onProgress(p: { donePaths: number; totalPaths: number; stage: StudyStage }): void;
}
export function runStudy(frozen: StudyInput, deps: StudyDeps): Promise<StudyResult>;
```

Constants: `FULL = min(settings.paths, 10000)`, at least 2,000 for a study (the historical model: all its paths, in every stage); `freshSeed(seed) = (seed XOR 0x80000000) >>> 0`. Distinct keys give independent Threefry streams, so the fresh paths share nothing with the search.

| Stage | What | Range |
| --- | --- | --- |
| `screen` | every candidate | `[0, n1)` |
| `refine` | variants of the best two (Roth only) | `[0, n1)` |
| `final` | the best `K` by the objective among eligible, plus naive and the current plan, extended | `[n1, FULL)` |
| `confirm` | winner, naive, the current plan if different, the runner-up outside the tie set | `[0, FULL)` with `freshSeed` |

`confirm` is skipped with the reason `no_sampling` for the historical and fixed models with fixed life expectancies. With mortality draws the historical model does have fresh deaths; confirm runs, and the text says that only the lifetimes are new.

A candidate whose input does not resolve or fails `validateInput` is listed with status `invalid` and its issue. An engine invariant error fails the study.

Determinism: the candidate list is a function of the frozen input; candidates are scored one after another in list order; ties break by list order; nothing reads a clock. Same `StudyInput` and engine version → same `StudyResult`, byte for byte, for any thread count.

## 5. The six studies

### 5.1 Withdrawal order

Naive: `default`. Candidates: `default`, `proportional`, `bracket_fill` at 0, 1, 2, 3, and the scenario's own order when it is none of these. All run at `FULL` (no screening). `cashReserveCents` is the scenario's. The scenario's conversion rule stays on: the order is compared inside the plan as it stands.

The page is a table: success, p10 and p50 `ATW`, lifetime federal tax, IRMAA, other charges, paired difference from naive.

Expect small effects. In the prototype taxable first was near the best order for three of four households; filling the 12% bracket cost 252,088 in one and gained 20,467 in another (§10.1). The page must not oversell.

### 5.2 Roth conversions

*Changed since: the search goes further than steps 1 and 2 below; see `docs/improvements.md`, "Combined retirement study".*

Naive: no conversions (`rothConversions` emptied, `conversions.kind` `schedule`). Every candidate is made by `deps.resolve(patch, settings)`, not by editing `base.settings`: a fill needs the synthetic Roth account that the resolver adds only when the settings ask for one, so without this a household with no Roth account could never convert in the study. The empty account changes no number of a plan that does not use it. Objectives: `after_tax_wealth` (default) or `success`.

1. **Screen**, `n1 = 2,000`: naive; the scenario's own schedule or rule; fill to bracket 0, 1, 2, 3; IRMAA tier 0, 1, 2 alone (only when a person reaches 63 inside the window); bracket 2 with tier 0, bracket 3 with tier 0, bracket 3 with tier 1; bracket 1 under the ACA limit and bracket 2 under it (only with a marketplace premium in the plan); level at 25%, 50% and 100% of `V / m`, where `V` is today's pre-tax balance and `m` the number of window years, rounded to 1,000 dollars, duplicates dropped. At most 18.
2. **Refine**, same paths, for the best two eligible rules by mean: a fill at 75% and 50% share; a level at 3/4 and 5/4 of its amount; either with the window's last age 3 years earlier; either with 3 years later (past the RMD age). At most 8 more. One round only.
3. **Final**, `K = 4`. **Confirm**.

Why no finer search: the objective is flat near its top. In the prototype a 12% fill, half a 22% fill and a level 100,000 or 150,000 lay within 5% of each other's gain.

Result extras: average converted a year and in total (real), the share of converting years whose tax came from pre-tax money, federal tax and IRMAA against naive, the break-even heir rate, and the winner scored at `h` = 0%, 12%, 22%, 32% from the stored means (no new runs).

### 5.3 Social Security claiming

For each person with `mode: "estimate"`: ages 62 to 70 in whole years whose claim month is not before the plan start (`claim_in_past` otherwise), plus the plan's own age when it has months. A person already receiving, or with no benefit, has one row or column. Two people: up to 81 cells (100 with both own ages off the grid; drop a duplicate of a whole year).

Each cell is `deps.resolve({ socialSecurity: { p1: { claimAge }, p2: { claimAge } } })`; the spousal and survivor rules then come from the engine.

Screen every cell at `n1 = 4,000`, final `K = 5`, confirm. Naive = the plan's current ages. Objective `success` or `lifetime_income`; default `success`. The grid shows both, marks the best cell of each and the tie set of the chosen one. **They often disagree**: the test couple had its best success at 70/65 and its highest lifetime income at 62/62. The page states that in words: later claiming insures long lives and bad markets, earlier claiming leaves more in average ones.

With a fixed life expectancy for a person the page warns that the answer mostly restates that age, and offers the mortality table.

### 5.4 Safe spending

Question: the highest base spending that succeeds in at least `targetBp` of paths (default 9000, allowed 5000 to 9900).

`B` replaces `spending.baseAnnualCents`; `essentialAnnualCents' = truncDiv(essential × B, base)`. Healthcare, long-term care, goals, phases and contributions stay. The input is changed directly, not re-resolved. Offered for `constant_dollar`, `guardrails` and `floor_ceiling`. For `fixed_percentage` and `vpw` the rule sets spending and success is about the floor, so the study returns `not_applicable` with that sentence. `base = 0`: `not_applicable`.

`need = ceil(targetBp × N / 10000)`, integer arithmetic. `S(B)` = success count. Step 100 dollars a year.

```
coarse, paths [0, 2000):   B = the plan's base; move by × 5/4 or × 4/5 until need is crossed (at most 12 moves)
                           bisect to within 1%
fine, paths [0, FULL):     bracket ± 3% around it, doubled until S(lo) ≥ need > S(hi); bisect on the 100-dollar grid
answer B*:                 S(B*) ≥ need and S(B* + 100) < need
band:                      the same bisection for need ± ceil(Z × sqrt(N p (1 − p))), p = target
confirm:                   success at B* and at the plan's base on fresh paths, with Wilson's interval
```

All probes are cached by `B`. Success is not proved monotone in `B` (cliffs, guardrails); the answer promises only the two inequalities above, and `nonMonotone: true` is recorded when any cached pair is out of order. Outcomes without an answer: `even_zero_fails` (`S(0) < need`) and `beyond_search` (still enough at the 12th step).

Text: "84,300 a year (between 83,700 and 84,900 with this many paths). On fresh paths it succeeded in 89.8%." If the fresh interval lies wholly below the target, the page says the answer is slightly optimistic by that much.

### 5.5 Earliest retirement

`who`: `p1`, `p2` or `together` (everyone not yet retired moves by the same number of years). Candidate = whole-year `retirementAge`, with any `retirementMonth` removed by the patch (`null` in the merge patch), re-resolved through `resolvePlan` from the frozen document (F7): contributions, salary, healthcare windows and spending start all move with it. The first candidate is "now": `retirementMonth` = the plan's start month. The last is age 75, or the planned age + 5 when that is higher, at most 90.

Search at `FULL`: bisect over the list for the first age with `S ≥ need`, then score the two ages before and the one after. If one of the two earlier ages also reaches `need`, move there and look back again (at most the length of the list). The answer is therefore an age that meets the target while the two before it do not. Confirm that age and the one before on fresh paths.

An age whose plan does not resolve is `invalid`, shown with the issue, and skipped. Outcomes: `now`, `age`, `none` (75 fails too). When the age before misses the target by less than its interval, it is marked "too close to call".

Social Security ages do not move with retirement. The page says so and links to the claiming study.

### 5.6 Sensitivity

Seven fixed runs at `FULL`, common random numbers, no search and no confirm: the plan; `returnShift` +100 and −100 bp on stocks, bonds and bills; base and essential spending × 11/10 and × 9/10 (`truncDiv`); everyone not yet retired one year earlier and one year later (§5.5's patch). A move that is not possible is `not_applicable` ("already retired").

Output: success, p50 and p10 ending wealth, the change in success with `won`, `lost` and whether it is distinguishable. The page draws a horizontal bar per change around the plan's own success rate, largest first, with the table under it.

## 6. Data: `plan_study`

Added to `packages/db/src/schema/retirement.ts`; one migration with the series kinds of §3.5 and charges.md §10.3.

| Column | Type | Notes |
| --- | --- | --- |
| `id`, `scenario_id` (cascade), `scenario_name`, `job_id` (set null) | as in `sim_run` | |
| `kind` | text | `STUDY_KINDS`, CHECK, mirror of shared `StudyKind` |
| `status`, `cancel_requested`, `progress_at`, `error_code`, `error_message`, `duration_ms`, `created_by`, timestamps | as in `sim_run` | the same shape CHECKs |
| `input` | jsonb | `StudyInput` |
| `study_hash` | text, 64 hex | below |
| `seed` bigint, `data_version`, `engine_version`, `baseline_as_of`, `profile_revision`, `scenario_revision` | as in `sim_run` | |
| `paths_total`, `paths_done` | integer | the budget; `paths_total` may rise once, when refine or a solver's probes are known |
| `stage` | text | for the progress line |
| `result` | jsonb | `StudyResult`, required when `done`; at most 512 KiB, checked in the service |

Unique partial index `plan_study_active_idx` on `((true)) WHERE status IN ('queued','running')`: **one active study for the household**. Indexes on `(scenario_id, kind, created_at desc)` and `(study_hash)`.

`StudyInput` (F7: it freezes what the resolver needs, not only the resolved input):

```ts
{ schemaVersion: 1, kind, params,                         // params: the kind's own strict object
  base: SimInput,                                         // resolved at request time
  source: { doc: RetirementProfileDoc, overrides, settings: RunSettings, baseline: RetirementBaseline,
            today: IsoDate, meta: ResolveMeta } }
```

`study_hash` = SHA-256 of `canonicalJson({ kind, params, base: hashableInput(base), source: { doc, overrides, settings, baselineHash } })`. `today` is stored but not hashed: the resolver reads it only for the age of the balances and for `meta`, and with it in the hash every claiming study would be called out of date the next morning. For kinds that never re-resolve (`withdrawal_order`, `safe_spending`) `source` is left out of the hash, so a new day with the same frozen input still finds the old result. Names inside `doc` are part of the hash for the other kinds; a rename then runs the study again, which is harmless.

`StudyResult` (stored, strict, version 1, no floats and no nulls):

```ts
{ schemaVersion: 1, kind, objective?, heirTaxBp, digest,
  candidates: Array<{ key: string, label: CandidateLabel, status: "scored" | "invalid" | "not_applicable", issue?: PlanIssue,
    stage: "screen" | "refine" | "final" | "fixed", paths: int, successPaths: int,
    afterTaxReal: { p10, p50, mean }, freeMean, deferredMean, lifetimeIncomeMean, federalTaxMean, chargesMean, irmaaMean,
    socialSecurityMean, vsNaive?: Paired, eligible: boolean, tied: boolean }>,
  winnerKey?, naiveKey?, currentKey?,
  confirm?: { seed: int, paths: int, winner: Score, naive: Score, pair: Paired, others: Array<{ key, score, pair }> },
  answer?: SafeSpendingAnswer | EarliestRetirementAnswer | SensitivityAnswer,
  verdict?, reasons: Array<{ code, data }>, breakEvenHeirBp?: int, notes: string[] }
Paired = { won, lost, meanDiff: Cents, seCents?: Cents, medianDiff: Cents, betterBp, successDistinct: boolean, moneyDistinct: boolean }
```

`digest`: FNV-1a (`aggregate.ts` `digest`) over every scored candidate's `ATW` and success columns in scoring order. Per-path columns are not stored (81 candidates × 4,000 paths is not worth keeping when they can be recomputed).

Retention, in the finishing transaction: the newest 5 `done` and 2 `failed` or `cancelled` per scenario and kind. No pinning: applying a result makes a scenario, which is kept.

## 7. Job and services

`JobType` and `JOB_TYPES` gain `retirement.study`; `AuditEntity` gains `plan_study` (delete only). `packages/db/src/services/retirementStudies.ts` mirrors `retirementRuns.ts`: `requestStudy`, `beginStudy`, `reportStudyProgress`, `completeStudy`, `failStudy`, `cancelStudy`, `requestStudyCancel`, `listStudies`, `getStudy`, `deleteStudy`, `applyStudy`, `failOrphanedStudies` (called in `sweepStaleJobs`), `pruneStudies`.

`requestStudy`, one transaction: lock the profile and the scenario; refresh the baseline by default as `requestRun` does; `freezeScenario`; `409 plan_incomplete` on an error; return the active study when its hash is equal, `409 study_in_progress` when another is active; return the newest `done` study with the same hash and engine version unless `force`; else insert and `enqueueJob(…, { dedupe: true, maxAttempts: 2 })`.

`apps/worker/src/jobs/retirementStudy.ts` follows `retirementSimulate.ts` step for step (crash guard, claim, version and parse checks, throttled progress, C7's error table). It opens **one** `createSimPool` for the whole study and closes it in `finally`. `SimEngine` in `context.ts` gains `createPool` and `runStudy` so suites inject a fake. New setting `RETIREMENT_STUDY_MAX_MS`, default 900,000, at most 1,800,000 (the stale sweep), one timer for the study.

The runner is serial, so a sync waits while a study runs. That is accepted for runs already (`.env.example` says so). At §9's estimates the wait is under two minutes on the reference machine; the page says "bank syncs wait until this finishes".

A new attempt after a crash starts from the beginning. No partial results are kept.

`applyStudy(studyId, candidateKey, name)`: only for a scored candidate of a `done` study. It creates a scenario with `createScenario`: the study scenario's **current** effective document and settings with the candidate's change on top (settings for orders and conversions; `claimAge`, `retirementAge` or a manual `spending.base` for the others), audited as a scenario creation with the study id in the notes line. If the scenario's revision has changed since the study: `409 study_stale` unless `acceptStale: true`. (Built: by content, not revision, so a note, a new name or an edit that was undone does not count; and `409 choice_not_applicable`, `acceptStale` or not, when the choice names a person who left the plan or has no claiming age any more.)

## 8. API

Under `/api/retirement`, in `RETIREMENT_ROUTES`, numbered after 24:

| n | Method, path | Role | Body / query | Response |
| --- | --- | --- | --- | --- |
| 25 | `POST /scenarios/:id/studies` | owner | `{ kind, params, today?, refresh = true, force = false }` (discriminated on `kind`) | 202 new, 200 reused: `{ study: StudyView, created, reused, baselineChanges }` |
| 26 | `GET /studies` | any | `scenarioId?, kind?, limit ≤ 50` | `{ items: StudyView[] }`, newest first, without `result` |
| 27 | `GET /studies/:id` | any | | `StudyDetail` = view + `result` |
| 28 | `POST /studies/:id/cancel` | owner | | `StudyView`; `409 study_not_active` |
| 29 | `DELETE /studies/:id` | owner | | `{ ok }`; `409 study_active` |
| 30 | `POST /studies/:id/apply` | owner | `{ candidateKey, name, acceptStale? }` | 201 `ScenarioView` |
| 31 | `GET /compare` | any | `scenarios=` 2 to 4 ids | `ComparisonResponse` |
| 32 | `POST /compare/runs` | owner | `{ scenarioIds: 2..4, today? }` | 202 `{ runs: SimRunView[], baselineChanges }` |

`StudyView` carries `current` (its hash is what a request would freeze now, same engine version), `stalled`, `progressBp`, `stage`, `verdict`. Solver answers and the winner's label are included, so the list needs no `result`.

Route 32 refreshes the baseline once and then requests each scenario's run with `refresh: false` in the same transaction, so all share one baseline hash (F8). An error issue in any scenario rolls everything back with its name. If settings differ in seed, paths or return model, the response's `warnings` name them; the runs are still made.

## 9. Budgets and run times

Measured speeds (F13). Phase 4 recorded 3.15 to 3.31 µs per path-year on one thread and 1.26 to 1.33 s for 600,000 path-years on three threads with nothing else running, so 2.2 µs of wall time per path-year. On 2026-12-24, with other work on the same four processors (load 2 to 4), the bench gave 5.7 and 7.8 µs on one thread and 1.7 to 2.3 s on a started pool of three. A retired couple cost 4.0 µs warm on one thread and 5.8 µs wall on three. Use **2.2 to 6 µs of wall time per path-year**. Three threads are not three times one.

Rules cost more. Prototype on the same machine, relative to the plain plan: `proportional` and `bracket_fill` 1.0 to 2 times, a level conversion about 1.2 to 2 times, a fill 1.6 to 4 times (every pass solves the year again). The table uses 1.5 and 3. Charges are not in these figures; charges.md §13 allows a quarter more per `assess`.

| Study | Paths (worst typical case) | Plan years | Factor | Path-years | Estimate |
| --- | --- | --- | --- | --- | --- |
| Withdrawal order | 6 × 10,000 + 3 × 10,000 | 29 | 1.5 | 3.9 M | 9 to 24 s |
| Roth conversion | 18 × 2,000 + 8 × 2,000 + 6 × 8,000 + 4 × 10,000 = 140,000 | 29 | 3 | 12.2 M | 27 to 73 s |
| Claiming, two people | 81 × 4,000 + 6 × 6,000 + 4 × 10,000 = 400,000 | 29 | 1 | 11.6 M | 26 to 70 s |
| Claiming, one person | 9 × 4,000 + 36,000 + 40,000 = 112,000 | 29 | 1 | 3.2 M | 7 to 20 s |
| Safe spending | 7 × 2,000 + 8 × 10,000 + 8 × 10,000 + 2 × 10,000 = 194,000 | 29 | 1 | 5.6 M | 12 to 34 s |
| Earliest retirement | 6 + 3 + 2 runs × 10,000 | 47 | 1 | 5.2 M | 11 to 31 s |
| Sensitivity | 7 × 10,000 | 47 | 1 | 3.3 M | 7 to 20 s |

Add about 0.1 to 0.2 s per candidate for the thread start of a run (a 500-path run took 0.16 to 0.21 s), about 10 s for the 81-cell grid. A plan of 60 years doubles the 29-year rows. These are estimates for four processors, not promises. The UI shows progress in paths and, once 10% is done, the time left from the measured rate; it never shows this table. The builder measures again with charges on and writes the results into the phase document; if the Roth study passes 3 minutes quiet, lower `n1` for refine before anything else.

## 10. Tests

### 10.1 Prototype evidence (guidance, not expected values)

A scratch copy of the engine with crude versions of §3.2 and §3.3, no charges, bootstrap model, `h` = 22%, paired against naive. "Won/lost" are futures.

| Household | Candidate | Paths | Mean gain ± se | Median gain | Won/lost |
| --- | --- | --- | --- | --- | --- |
| G1 | fill 12% | 4,000 | +1,014,122 ± 12,767 | +782,910 | 0/0 |
| G1 | half of 22% | 4,000 | +1,030,694 ± 13,250 | +789,867 | 0/0 |
| G1 | level 150,000 | 4,000 | +1,048,948 ± 15,399 | +752,630 | 0/0 |
| G1, seed 2147483649 | the same three | 4,000 | +1,010,594; +1,026,950; +1,043,445 | | 0/0 |
| G1 | order `bracket_fill` 12% | 2,000 | −252,088 ± 4,850 | −201,337 | 0/0 |
| G2 | order `bracket_fill` 12% | 5,000 | +20,467 ± 341 | +15,526 | 7/0 |
| G3 | claim 70/65 against 62/62 | 5,000 | success 4,530 against 4,311 | | 240/21 |
| G3, seed 77 | claim 70/66 against 62/62 | 5,000 | 4,539 against 4,323 | | 245/29 |
| G3 | fill 12% | 5,000 | +133,546 ± 3,625 | +70,134 | 12/36 |
| G3 | level 60,000 | 5,000 | +204,713 ± 4,260 | +123,903 | 35/7 |
| G4, `h` = 12% | fill 12% | 5,000 | −14,935 ± 476 | −11,490 | 0/158 |

Lessons used above: pairing works (one pair of cells differed by 13,895 ± 287 while one cell's own mean had a standard error of 26,599); the winning cell changed with the seed (70/65, 70/66) while the tie set did not; the G1 gains are close to equal, so the study must show ties and not one magic number.

### 10.2 Hand cases, scores and statistics

- **O1, after-tax wealth.** End: cash 10,000, taxable 100,000 (basis 60,000), pre-tax 200,000, Roth 50,000, HSA 20,000 nominal; `cpi` 1.25; `h` 22%. Free 160,000 / 1.25 = 128,000; deferred 220,000 / 1.25 = 176,000; `ATW` = 128,000 + 0.78 × 176,000 = **265,280.00**. The basis plays no part.
- **O2, break-even.** Δfree +36,000, Δdef −40,000: `h*` = 1 − 0.9 = **10%**. At 22% the gain is 36,000 − 31,200 = 4,800; at 5% it is 36,000 − 38,000 = −2,000.
- **O3, McNemar.** 40/19: 20² / 59 = 6.78 > 3.841, distinct. 29/21: 7² / 50 = 0.98, not. 5/0: 16 / 5 = 3.2, not. 6/0: 25 / 6 = 4.17, distinct. 0/0: not.
- **O4, money.** Differences 100, 200, 300, 400: `D` = 250; Σd² = 300,000; se = √((300,000 − 250,000) / 12) = **64.55**; 250 > 1.96 × 64.55, distinct; at `TIE_Z` 166.27, still distinct. Nearest-rank median 200.
- **O5, selection.** Naive 1,000,000. A +50,000 with won/lost 1/12; B +40,000 (0/0); C +39,500, not distinguishable from B; list order naive, A, C, B. A: 10² / 13 = 7.69 > 3.841, ineligible. Leader B, tie set {C, B}, winner **C**.
- **O6, fresh seed.** 1 → 2,147,483,649; 2,147,483,649 → 1.
- **O7, need.** Target 90% of 10,000 = 9,000; of 69 start years: ceil(62.1) = **63**.

### 10.3 Hand cases, engine

Tax figures: `data/tax/federal-2026.json` (Rev. Proc. 2025-32, primary, already in the repository): joint standard deduction 32,200; 12% ends at 100,800; tax there 2,480 + 12% × 76,000 = 11,600. Two people born January 1964, retired January 2026, one flat year (all returns and inflation 0), no charges, taxable yields 0. Each fill result may lie up to 100 below the exact ceiling amount, never above.

- **O8.** Cash 300,000, need 50,000, IRAs 1,000,000; fill 12%. C = 100,800 + 32,200 = **133,000**, tax 11,600, withdrawn from cash 61,600.
- **O9.** The same without cash. Withdrawal w = 50,000 + 11,600 = 61,600 from pre-tax, so C = 133,000 − 61,600 = **71,400**. (The prototype stopped at 71,356 with tax 11,594.)
- **O10.** O8 with a pension of 30,000: C = **103,000**, withdrawn 31,600.
- **O11.** O8 with benefits of 40,000 (taxable part at its cap, 34,000): C = 100,800 + 32,200 − 34,000 = **99,000**. Check the cap: provisional income 99,000 + 20,000 = 119,000; 0.85 × (119,000 − 44,000) + 6,000 = 69,750 > 34,000.
- **O12.** O8 with share 50%: C = **66,500**; ordinary taxable income 34,300; tax 2,480 + 12% × 9,500 = 3,620.
- **O13, IRMAA ceiling.** Plan year 2027, both 63 with Medicare from 65, cash pays everything, no other income, bracket index 3 with tier 0. The joint limit without a surcharge is 224,000 (charges.md §4.3 case I1; CMS, primary there). C = **224,000**: the 24% bracket reaches further. With both aged 60 the ceiling does not apply and C is the bracket's. Same plan at 63 with tier 1: C = the second joint threshold.
- **O14, penalty guard.** One person aged 57, no cash, taxable 5,000, need 4,000, IRA 500,000, fill 12%. At C = 0 the taxable account pays the need. A conversion whose tax is above the 1,000 left would draw on the IRA with a penalty, so the result has tax ≤ 1,000 and `PEN10` = 0. Single, no other income: C ≤ 16,100 + 10,000 = **26,100** (10% × 10,000 = 1,000).
- **O15, proportional.** Available 60,000 taxable, 30,000 pre-tax, 10,000 free Roth; x = 20,000 → **12,000 / 6,000 / 2,000**.
- **O16, bracket fill.** X = 25,000, x = 40,000, taxable 30,000 → pre-tax 25,000, taxable 15,000. With taxable 10,000 and Roth 50,000 → 25,000 / 10,000 / 5,000.
- **O17, bracket fill with real tax.** O8's couple, no cash, taxable 30,000 at basis, Roth 200,000, IRAs 1,000,000, need 150,000, order `bracket_fill` 1. X = 133,000, tax 11,600, total 161,600: pre-tax **133,000**, taxable **28,600**, Roth 0.
- **O18, return shift.** Growth 1.07 with +100 bp → 1.08; year 0 of a plan with two months, growth 1.01 → 1.01 + 0.01 × 2 / 12 = **1.0116667**; growth 0.004 with −100 bp → 0. Inflation unchanged bit for bit.
- **O19, person order** (the hand-out alone, `c` given). People born 1955 (RMD at 73) and 1964 (75), both retired, 40,000 and 500,000 pre-tax, `c` = 133,000: the first converts 40,000, the second 93,000. (133,000 is not this couple's room: the person of 71 adds the aged and the senior deduction.)
- **O20.** `score` over `[0, 2000)` and `[2000, 5000)` equals `score` over `[0, 5000)`, and 0, 1 and 3 threads agree.

Properties, 2,000 random years with charges on: a fill never leaves a ceiling exceeded that was kept at C = 0; `PEN10 + PEN20` never rises; `available ≥ 0`; the cash identity of charges.md §2.2 holds; the plan with `kind: "schedule"` gives v1's digests with charges off.

### 10.4 Hand cases, solvers (with a fake `score`)

- **O21, safe spending.** Ten paths that fail above 40, 45, 50, …, 85 thousand. Target 80%: need 8, paths at or above 50,000 number 8 → **50,000**, and 50,100 has 7. Target 90%: **45,000**. Target 99%: need 10, **40,000**.
- **O22.** The same with one path that also fails between 47,000 and 48,000: at 80% either 50,000 or 47,000 is a valid answer, depending on whether a probe falls in the gap. Assert the two inequalities, not one number, and `nonMonotone` true when the cached probes show it.
- **O23, earliest age.** Success 60: 80%, 61: 86%, 62: 89.4%, 63: 90.6%, 64: 92%, N = 10,000, target 90% → **63**. Age 62 has Wilson's interval 88.8% to 90.0%, so it is marked too close to call only if its upper bound reaches 9,000 bp: center (0.894 + 0.000192) / 1.000384 = 0.89385, half 0.00603, upper 0.89988 → **not** marked. At 89.5% the upper bound is 0.90086 → marked.
- **O24.** Non-monotone: 61 at 90.2%, 62 at 89.9%, 63 at 90.5% → 61, because 59 and 60 miss.
- **O25, claiming with one receiver.** p1 receiving, p2 aged 64 in the plan's first month: rows 1, columns 64 or 65 (by month) to 70; no cell before the plan start.

### 10.5 Database, worker, API, web

Lifecycle suites copied from the run suites: one active study, reuse by hash, `force`, cancel while queued and running, orphan sweep, crash guard, version change, retention, viewer 403 on every mutation, route table agreement. `apply` for each kind round-trips: the new scenario's frozen input equals the candidate's input apart from `meta` (hash equality). A study with a fake engine whose `score` throws leaves no thread and no active row.

Web: pure tests of the label and sentence functions; one Playwright-style check at 1280 and 390 px per page state.

## 11. Scenario comparison

`compareRuns(inputs)` in `packages/shared/src/retirement/compare.ts` (pure), fed by `packages/db/src/services/retirementCompare.ts` from each scenario's newest `done` run and its series.

Runs are **paired** when these are equal: `meta.baselineHash`, `plan.startYear` and `firstYearMonths`, `settings.seed`, the return model settings, effective path count, engine and data versions. Life expectancies may differ: the market is still the same. Paired: `won`, `lost`, mean and median difference of ending wealth, `ATW` and federal tax plus charges, each with §2.2's tests, against the first scenario. Not paired: the figures stand side by side with no verdict on differences, the reason is named ("different starting balances: 11/08/26 and 12/20/26"), and the owner gets "Run all on the same balances" (route 32).

```ts
ComparisonResponse = {
  scenarios: Array<{ scenario: ScenarioSummary, run: SimRunView | null, summary: SimSummary | null }>,
  pairing: { paired: boolean, reasons: PairingReason[] },
  pairs: Array<{ scenarioId, success: { won, lost, distinct }, ending: PairedMoney, afterTax: PairedMoney, taxesAndCharges: PairedMoney }>,
  changes: Array<{ scenarioId, plan: OverrideChange[], settings: OverrideChange[] }>   // against the first scenario
}
```

**What changed** has two parts:

- *Inputs*: `overrideChanges(docA, diffPatch(docA, docB))` on the effective documents, in words by `changeLabel`; and the same two functions on the settings objects (both are plain JSON) with a new `settingLabel(path, before, after)` in `apps/web/src/lib/retirement.ts` ("Fill the 12% bracket with conversions until 74", "Order: proportional instead of taxable first", "Tax on heirs 12% instead of 22%"). No change: "The plans are the same."
- *Outcomes*: one sentence per measure, built only from distinct differences. "Funded in 24 more futures of 10,000. Median ending wealth 310,000 higher. Federal tax 84,000 lower and IRMAA 3,200 higher over a lifetime." A difference that is not distinct reads "Success: no difference this simulation can show (31 futures better, 27 worse)."

It does not split the outcome between several changed inputs: with more than one change the page adds "These changes were made together; to see one alone, make a scenario with only that change."

IRMAA per scenario comes from `summary.charges.lifetimeIrmaaRealP50`; the paired tax figure uses `lifetime_tax_real_cents + lifetime_charges_real_cents`. A v1 run has neither charges nor `ATW`: the cell reads "not in this run" and pairing fails on the engine version.

Hand case **O26**: four paths, ending A = 10, 0, 30, 40 and B = 12, 5, 30, 38 (thousands), depletion A = path 2 in 2050, B none: won 1, lost 0, not distinct (0 > 3.84 is false); mean difference +1,250; nearest-rank median of (−2, 0, 2, 5) = 0.

## 12. Web

New sub-navigation entry "Decisions" after Results, and "Compare" on the Scenarios page.

| Path | Page |
| --- | --- |
| `/retirement/decisions?scenario=` | `DecisionsPage`: six cards |
| `/retirement/decisions/:id` | `StudyPage` for one study |
| `/retirement/compare?scenarios=a,b` | `ComparePage` |

**`DecisionsPage`.** Scenario picker (default scenario first). One card per study: the question ("Which accounts should pay first?", "Should I convert to Roth?", "When should we claim?", "How much can I spend?", "How early can I retire?", "What if I'm wrong?"), its options inline (objective, target, whose retirement), the latest answer in one line with its date and a stale mark from `current`, and Run. While a study is active its card shows the stage, progress and Cancel; the other Run buttons are disabled with "One study at a time".

**`StudyPage`**, top to bottom:

1. The verdict sentence from `verdictText(result)` (pure, `apps/web/src/lib/retirementStudies.ts`), with fresh figures only. Examples: "Filling the 12% bracket with conversions leaves about 1,010,000 more after tax than not converting, and it was better in 99% of futures." / "No conversion beat leaving the money alone. If your heirs pay 12%, converting only helps above 19%." / "Nine claiming choices are equal here. Yours is one of them."
2. For a money winner: gain on the search paths and on fresh paths, side by side, with one line on why the second is the one to use.
3. The comparison: a table for orders and conversions; the 9 × 9 grid for claiming; the solver's curve of tried values with the band; the bars for sensitivity. Tied rows carry "same as best". Ineligible rows carry "more futures fail".
4. Taxes: federal, IRMAA, marketplace, state, winner against naive.
5. "Save as a scenario" (owner): a name, then the scenario editor with a Run button.
6. Assumptions: paths, seeds, heirs' rate with a link to change it, engine and data versions, notes, `PLANNER_DISCLAIMER`.

The claiming grid is one sequential color scale with the number printed in every cell, person 1 in rows, person 2 in columns, a toggle between success and lifetime income, and outlined best and current cells. It is a real `<table>` with row and column headers. At 390 px it becomes a list of the tied and current choices, best first, with "Show all 81" opening the table in a scroll container; the page body never scrolls sideways. Other tables keep three columns at 390 px (choice, success, gain) and open a row for the rest. The solver curve and the bars follow `charts/retirementOptions.ts` and each has "Show as table".

States, every page: no profile (link to it); plan with errors (first issue, linked); no study yet; queued; running; stalled (120 s without progress: "The worker stopped answering", Cancel); cancelled; failed (message, Run again); done; done but not `current` ("Your plan changed since this ran", Run again); `not_applicable` with its sentence; API unreachable (the shell's notice). Polling every 2 s while active, as run pages do.

Viewer: sees every page and result; no Run, Cancel, Delete or Save, and no disabled ghosts of them.

`ComparePage`: up to four scenarios as columns (cards stacked at 390 px, the first one repeated as the reference), the pairing notice, What changed, the figures (success, p10 and p50 ending, after-tax ending, lifetime spending, federal tax, IRMAA, other charges) and the median fans overlaid (`fan.real.p50`) with a table view.

Settings form: heirs' rate, order and conversion rule in the run settings (these replace the sentence "v2's order choices are not shown"), with help text from §2.1 and §3.

## 13. The Phase 5 gate suite, this area

`apps/api/src/plannerV2Gate.test.ts` drives real studies through the API and an in-process worker with the real engine; `docs/phase-5-gate.md` records the figures. Named households, charges on, state CO, plan start January 2027, bootstrap with 10-year blocks, seed 1, 60/40 portfolios:

| Name | Household | Study | Must hold |
| --- | --- | --- | --- |
| G1 "large IRA" | couple born 1965, fixed ages 92 and 94, IRAs 1.6 M and 0.4 M, Roth 50,000 and 10,000, taxable 700,000 (basis 500,000), cash 50,000, spending 100,000, benefits 3,200 and 1,600 at full age claimed at 70 and 67 | Roth | `beats_naive`; the tie set and break-even rate reported |
| G1m | G1 with a marketplace quote: 1,000 a month each, quoted at 62, enrolled = benchmark | Roth | any verdict; it must differ from G1's figures, name `charges_eat_it` when that is the reason, and the ACA-capped candidates must be scored. The only gate household with a credit at stake |
| G2 "Roth and IRA" | single born 1965, age 92, IRA 1.2 M, Roth 600,000, taxable 100,000 at basis, cash 20,000, spending 80,000, benefit 3,000 at 67 | order | `beats_naive`, or a reason code if charges turn it |
| G3 "tight couple" | born 1965 and 1967, mortality tables, IRA 700,000, Roth 100,000 and 10,000, taxable 300,000 (basis 200,000), cash 30,000, spending 80,000, benefits 2,800 and 1,200, plan claims 62/62 | claiming (success) | `beats_naive`; then safe spending at 90% and earliest retirement on the same plan |
| G3 | the same | Roth | no recommended candidate has distinguishably lower success |
| G4 "modest" | single born 1965, age 92, IRA 250,000, Roth 10,000, taxable 150,000, cash 20,000, spending 45,000, benefit 2,500, `h` 12% | Roth | fills are not recommended (the prototype lost with them); `naive_best`, `mixed` or `not_confirmed` with at least one reason code whose numbers are right. Level amounts were not run here in the prototype: if a small one wins, record `beats_naive` and prove the explanation path with O5 and a fake scorer |

The prototype ran these households without charges (§10.1), so the direction is expected, not proved. If charges turn G1 or G3, the study's explanation is checked by hand and recorded; the scenario is not tuned until it wins.

The gate asserts:

1. **Reproducible.** Each study run twice with `force`, once with 0 threads and once with 3, gives equal `StudyResult` documents (`canonicalJson`). A stored digest per scenario pins them to the engine version.
2. **Better or explained.** The table above, on fresh paths. A third seed (12345) must give the same verdict for G1 and G3 claiming.
3. **Solvers.** Safe spending: `S(B*) ≥ need > S(B* + 100)` recomputed with plain `runSimulation`; the band contains the answer for seed 12345. Earliest retirement: the two inequalities, and each age's frozen input equals a hand-edited profile's (hash).
4. **Applied means the same.** The winner saved as a scenario and run normally gives the study's success count and `ATW` percentiles exactly (same seed and paths).
5. **Independent check of the optimum.** For G1 a brute-force list of 31 level amounts (0 to 300,000 by 10,000) at 2,000 paths: the study's winner is not distinguishably worse than the best of them, or is within 2% of its gain. This catches a search that misses the top.
6. Hand cases O1 to O26 pass. They are imported by the gate file of the package that holds the code (`packages/retirement/src/gate.test.ts` for the engine and the studies); the API gate cannot import another package's tests.
7. Time is recorded, never asserted.

## 14. Needed from `charges.md`

1. `CT` slots 10 to 19 as described there, current-year thresholds in nominal dollars, both statuses, valid in every plan year. Used as in §3.3.
2. `Assessment.cliffRoom` and `CLIFF_NONE`, kept true when a conversion raises MAGI with `w` unchanged. `room` is annual; §3.3 multiplies by `f`.
3. `yearCharges` must not depend on conversions. It runs before them and is not repeated per pass. `prepareAssessYear` may be called several times a year: the accumulation baseline must stay idempotent.
4. `PATH_SCALAR.IRMAA_REAL`, `ACA_NET_REAL`, `STATE_TAX_REAL`, for the score columns.
5. `chargesInto` may be called up to 7 × 24 + 7 times a year in a filled year; no per-call state.
6. `planWithdrawals` returning a boolean: §3.2's policies inherit it, `fillConversions` ignores it on all but the last pass.
7. The HSA's qualified amount including IRMAA (its §2.1) before `fillConversions` runs. It does.
8. Colorado's treatment of conversions is an open question there. It feeds straight into G1; the study page's assumptions list repeats it.

One schema version 2 for every document and one migration, in the first build step, with the fields of both files.

## 15. Build order

`docs/phase-5-plan.md` turns these steps into lanes and binds where the two differ.

1. Shared: v2 settings and results with charges' fields, `paired.ts`, `compare.ts`, study schemas, upgrades, migration, enum mirrors.
2. Engine: `returnShift`; deferred wealth and series; order policies (O15 to O17); T41 digests unchanged.
3. Engine: `fillConversions` with O8 to O14 and O19, after charges step 4 (it needs `cliffRoom` and `CT`).
4. `pool.score`, `plannerEnv.ts`, studies driver with fake-score cases O21 to O25; measure F13 again and set the budgets.
5. Services, job, routes, comparison.
6. Web pages and forms, checked at desktop width and at 390 px.
7. Gate suite, then review by someone who did not build it.

Steps 1 and 2 can start beside charges; 4's driver can start on a fake scorer at once.

## 16. Limits and deviations

- The conversion search is a fixed candidate list with one refinement, not a year-by-year optimum. A dynamic program over wealth, basis and age would be a different engine. Check 5 of the gate measures what this costs.
- Orders, conversions and claiming are each optimized with the others held as the plan has them. (Since then a seventh study searches them together: `docs/improvements.md`.) Joint search is not offered; the page suggests saving a winner and studying the next question from there.
- Claiming ages are whole years. The spec says "every combination of claiming ages"; months would give 9,409 pairs.
- Lifetime after-tax income counts what is left, not only what was received (§2.1).
- Success treats a 1-dollar shortfall in one late year like a total failure, as in v1. The p10 figures stand beside it for that reason.
- Fresh paths correct for luck in the simulation, not for a wrong return model. Sensitivity and the other return models are the check on that.

## 17. Sources and unverified figures

Read on 2026-12-24 with curl from www.irs.gov (all answered 200):

| Used for | Source | Mark |
| --- | --- | --- |
| Basis at death | Publication 551, "Inherited Property", https://www.irs.gov/publications/p551 | primary |
| Traditional and Roth balances to heirs | Publication 590-B (2025), https://www.irs.gov/publications/p590b | primary |
| Income in respect of a decedent | Publication 559 (2025), https://www.irs.gov/publications/p559 | primary |
| HSA at death | Publication 969 (2025), https://www.irs.gov/publications/p969 | primary |
| 2026 brackets and deduction in the hand cases | `packages/retirement/data/tax/federal-2026.json`, Rev. Proc. 2025-32 | primary, as marked there |
| 224,000 joint IRMAA limit for 2027 | `docs/design/phase-5/charges.md` §4.3 and §15, CMS | primary; the lead read the CMS page again and it says "less than or equal to $224,000" |
| Heirs' tax rate 22% | none: an assumption the owner can change | unverified |
| `TIE_Z`, `WILSON_Z` | computed with the engine's `invNorm` | derived |
| Speeds | `docs/phase-4-plan.md`; `bench/run.ts` and scratch timings on 2026-12-24 | measured |

## 18. Questions for the owner

Each has a default, so none blocks the build.

1. **Heirs' tax rate.** Default 22%, federal and state together. If the money goes to charity, 0% is right and conversions lose much of their value.
2. **Average or typical future.** Wealth is ranked by the average gain, and a recommendation also needs a positive median gain. Ranking by the median alone is a one-line change.
3. **Claiming default.** Success first. The other choice, lifetime income, often says "claim early".
4. **What lifetime after-tax income means.** Here: spent plus left. Say so if only the income received should count.
5. **±1% returns.** Applied to stocks, bonds and bills together, inflation unchanged.
