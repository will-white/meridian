# Phase 5: charges in the year loop (IRMAA, ACA, state income tax)

Area design for planner v2. It builds on `docs/design/phase-4/seams.md` §7 (F1 to F4, F10, F13) and on the engine as it stands in `packages/retirement/src`. Precedence: the spec, then the phase plan, then this file. The spec asks for "Medicare IRMAA surcharges, using income from two years earlier", "ACA marketplace premiums and subsidy eligibility for pre-Medicare years, modeled from a configurable rule set" and "State income tax module, starting with Colorado".

Nothing here is built. Money inside the engine is float64 dollars; in stored documents it is integer cents as strings. `y` is a calendar year, `t = y − startYear`, `f` the year fraction (1 except in plan year 0), `L` the last published tax year (2027), `F(y)` the price factor `PR.CPI_FACTOR` (1 through `L`).

## 1. Decisions

| # | Decision | Reason |
| --- | --- | --- |
| C1 | `otherCharges = IRMAA + (marketplace premium − premium tax credit) + state income tax`. Federal tax stays alone in `Assessment.tax` | F2; every stored v1 figure keeps its meaning |
| C2 | IRMAA is known before the withdrawal solve (it depends on `y − 2`). The credit and the state tax are recomputed in every `assess` | They depend on the candidate `w` |
| C3 | Only the IRMAA surcharge is added. The standard Part B and D premiums stay in `healthcare.medicareAnnualCents` | They are already an input |
| C4 | The marketplace premium is a new input per person. `preMedicareAnnualCents` then means the other pre-Medicare health costs | Avoids counting it twice; the form and a warning say so |
| C5 | IRMAA uses the filing status of the look-back return, so the joint table lasts through the second year after a death | §4.1 |
| C6 | No SSA-44 appeal is modelled. Listed in `NOT_MODELLED` | It overstates the cost in the years after a stop of work or a death; a choice for the owner (§15) |
| C7 | ACA rule sets: `current_law` (default) and `enhanced_restored` (illustration) | The enhanced credit ended after 2025 and an extension is not law |
| C8 | Applicable percentages after `L` are held at `L`'s values; poverty guidelines grow with prices | The statutory index needs premium and income forecasts the engine does not have |
| C9 | Colorado rule sets: `current_law` (4.4% in 2026, the graduated schedule from 2027) and `flat_4_40` | The graduated schedule is in litigation |
| C10 | TABOR: no refund and no rate cut is ever assumed. One explicit setting, `taborRateCutBp`, default 0 | A refund depends on state revenue |
| C11 | A state without a module, including a state with no income tax, gives a warning and `stateTax.modelled = false`. Its tax is never shown as 0 | The task's rule; "no income tax" is a fact somebody must enter and source |
| C12 | New tables are separate (`ChargeLaw`, `CT`, `CH`). The reserved `TR`, `PR` and `TO` slots stay reserved | Charges have their own indexing and are not federal tax |
| C13 | Every charge has a switch. Frozen v1 inputs upgrade with all off; saved scenarios and profiles upgrade with all on | A frozen run must reproduce; a living plan should follow the law |
| C14 | The solver treats every step of annual income as an explicit cliff: the 400% limit and Colorado's two, 300,000 (the addback) and 75,000 or 95,000 (Social Security from 55 to 64). *Changed after the Phase 5 review; first only the 400% limit was* | Left to F4's contract, the 300,000 step cost a household up to 2,126 dollars in one year, not the 1,400 first written here, and could fail a year that a smaller withdrawal pays (§7.4, K7) |
| C15 | One shared schema version 2 of each document for all of Phase 5 | `optimizers.md` adds its fields to the same version (§10.6) |

## 2. Order in the loop and the cash identity

### 2.1 Step order in `loop.ts`

`beginYear, yearIncome, yearContributions, `**`yearCharges`**`, preStartYear, yearSpending, forcedFlows, …` (the rest unchanged).

`yearCharges(ps, t)` is new. It writes `ps.chargeIn` (`CI`, §3.3) for the year: ages, months of IRMAA, months of marketplace cover, the premium amounts, the household size, and the IRMAA surcharge from the two-year look-back. Nothing in it depends on `w`. It also writes the part of those months before `spending.startMonth` into `ps.preChargeIn` in the first drawdown year.

`yearSpending` sets `ps.qualifiedMedical = decision.healthcare * f`. It becomes that plus the year's IRMAA surcharge: Medicare premiums from age 65 are HSA-qualified (Publication 969, primary; that it names no IRMAA surcharge separately is noted). Marketplace premiums are not added; Publication 969 allows only COBRA-type cover, cover while unemployed, and long-term care insurance before 65.

*After the Phase 5 review:* Publication 969 allows Medicare premiums only from the HSA of an account beneficiary who is 65: "if you, the account beneficiary, aren't 65 or older, Medicare premiums for coverage of your spouse or a dependent (who is 65 or older) aren't generally qualified medical expenses" (read again on 2026-12-24). So the surcharge, and the entered cost on Medicare with it, counts only for such an owner. That entered cost is not split into premiums and care: all of it follows the rule, which is slightly strict for a couple's younger owner and is listed as `hsa_premiums` in `NOT_MODELLED`. In a year when one of two living people is 65 and the other is not, `YearView.medicareMedical` holds these costs for person `medicareOwner`, whose HSAs pay them first; `qualifiedMedical` holds the rest, shared over what is left of every HSA, in the order's tier 2 and in `assess` alike. An owner who turns 65 within the period counts as 65.

Case H2. Couple of 67 (on Medicare) and 61, MAGI 500,000 two years back, joint: surcharge 12 × 548.90 = 6,586.80. The younger one's HSA alone: x − 0.2x = 6,586.80, **8,233.50** with 1,646.70 of additional tax; with 4,800 entered for Medicare **14,233.50**. An owner of 66 pays 6,586.80 and no tax.

The order must see the same amount. `buildTiers` caps tier 2 (HSA for medical) at `decision.healthcare × yearFraction` today, so the surcharge would be qualified in `assess` and still be drawn last, from tier 9. `YearView` and `TierView` gain `qualifiedMedical` (the period's dollars, written by `yearSpending`) and `buildTiers` reads it instead. With charges off it is the same double, so no v1 digest moves.

Case H1. Single, 66, whole year 2027, on Medicare, 150,000 two years back (single): surcharge 12 × 249.10 = 2,989.20. Healthcare 8,000, HSA 20,000. Tier 2 = **10,989.20**, tier 9 = **9,010.80**; a withdrawal of 10,989.20 has `HSA_TAXABLE` 0 and `PEN20_BASE` 0. Before this change tier 2 was 8,000.

### 2.2 `assess`

At the end of `assessInto`, after `federalTaxInto`:

```
tax.chargesInto(ps.chargeLaw, ps.chargeTable, t × CT_REC, ps.chargeIn, pp, out.taxResult, ti, out.charges)
other = out.charges[CH.TOTAL]
drawdown:      net = cashIncome + rmdTotal + withdrawn − employeeTotal − payrollTotal − need
                     − (total − taxBaseline) − (other − otherBaseline) − preStartCash
accumulation:  net = rmdTotal + withdrawn − need − (total − taxBaseline) − (other − otherBaseline)
```

**This changes the drawdown formula**: today it subtracts `other` without its baseline. `prepareAssessYear` sets, in a drawdown year, `ps.otherBaseline = ps.preStartCharges` (0 in every year but the first drawdown year). In accumulation it stays `ps.baseline.otherCharges`.

What the accumulation rule means: charges that exist with no withdrawal (IRMAA of someone working past 65, the premium of a spouse who stopped first, state tax on wages) are taken as paid out of pay, exactly as federal tax is. Say so in the rules view.

`preStartYear` computes the charges of the months before `spending.startMonth` with the same `chargesInto`, given `ps.preTaxOut`, `ps.preTaxIn`, `ps.preChargeIn` and a per-person scratch `ps.prePp`. It must fill `prePp` (`WAGES`, `PENSION` by recipient, `SS_GROSS`); today it only has household sums. `ps.preStartCharges` = its `CH.TOTAL`.

Year identity, which the year table and the property test check:

```
income.total + withdrawals.total = (tax.total − preStart.tax) + payroll
    + (charges.total − preStart.charges) + contributions.employee
    + spending.funded + surplusSaved + preStart.takeHome
```

`YEAR_FLAG.UNPAID_TAX` now means "tax and charges exceeded all the cash there was". Update its comment and label.

### 2.3 Records

`Assessment` gains two members. Both are owned by the caller, like the rest.

```ts
/** The year's charges (`CH` slots). */
readonly charges: Float64Array;          // CH_REC
/** Dollars of annual MAGI left below the 400% limit; CLIFF_NONE when no credit is at stake. */
cliffRoom: number;                       // add to doubleFields([...])
```

`CLIFF_NONE = 1e15`, a finite double (an infinity would give NaN in false position). `createAssessment()` builds them. The literal `Assessment` in `loop.properties.test.ts` needs both.

`CARRY` gains `STATUS_1: 4` and `STATUS_2: 5`; `CARRY_REC = 6`. `applyTaxState` shifts them with `MAGI_1` and `MAGI_2`, storing `ps.status` (0 single, 1 joint).

`PP.RESERVED0` becomes `PP.TRAD_PENALTY: 9`: the pre-tax part alone of the 10% base (`PEN10_BASE` also holds the Roth part). Written beside `PEN10_BASE` in the pre-tax branch of `assessInto`. Not summed into `TI`.

## 3. The new tax-area module

New directory `packages/retirement/src/tax/charges/`:

| File | Holds |
| --- | --- |
| `layout.ts` | `CT`, `CI`, `CH` slots, `CLIFF_NONE` |
| `chargeData.ts` | Zod schemas and static JSON imports of §8, in the manner of `taxData.ts` (`FigureVerification`, `TaxDataError`) |
| `compile.ts` | `compileChargeLaw(run settings, state)`, `fillChargeTables` |
| `irmaa.ts` | `irmaaYearFrom` |
| `aca.ts` | `applicableBp`, the credit |
| `state.ts` | the registry `STATE_MODULES: Partial<Record<string, StateModule>>`; `co.ts` the Colorado module |
| `charges.ts` | `chargesInto` |

`TaxFunctions` (`tax/functions.ts`) gains three members, so loop tests can stub them:

```ts
/** Once per path: the indexed thresholds, surcharges, guidelines and premium factors. */
readonly fillChargeTables: (law: ChargeLaw, cpi: Float64Array, prog: Float64Array, out: Float64Array) => void;
/** The year's IRMAA surcharge by person into CI slots, from the carried MAGI and status. */
readonly irmaaYearInto: (table: Float64Array, off: number, carry: Float64Array, ci: Float64Array) => void;
/** Credit, state tax and total into a CH record. */
readonly chargesInto: (law: ChargeLaw, table: Float64Array, off: number, ci: Float64Array,
                       pp: Float64Array, to: Float64Array, ti: Float64Array, out: Float64Array) => void;
```

`src/testing/stubs.ts` gets `noChargesInto` and `flatChargesInto(rate, limit, jump)` (§7.4 uses the second). `stubTaxFunctions()` defaults to no charges.

### 3.1 The no-allocation rule

The functions above follow the engine's existing rules: records and typed arrays only, no double passed or returned, every candidate computed before a choice, no branch first reached in a rare year. In practice:

- The state module is chosen once in `compileChargeLaw`, as an integer `law.stateKind` (0 none, 1 Colorado), and called through one `switch`-free path: compute with Colorado's arrays, multiply by `law.stateOn` (0 or 1). A second state later adds a function reference in `ChargeLaw`, fixed for the run.
- ACA and IRMAA are always computed, with 0 months when they do not apply.
- `federalTax.heap.test.ts` has the pattern; add `charges.heap.test.ts` (100,000 calls mixing below, at and above each cliff, `gcCount` 0, `heapDelta` under 64 KiB). The loop's own zero-allocation test must also run with all charges on.

### 3.2 `CT`: per path, per year (`ps.chargeTable`, `CT_REC = 32`)

| Slots | Content |
| --- | --- |
| 0 to 4 | Part B surcharge per person-month, tiers 1 to 5 |
| 5 to 9 | Part D surcharge per person-month, tiers 1 to 5 |
| 10 to 14 | thresholds, single |
| 15 to 19 | thresholds, joint |
| 20, 21 | poverty guideline for one person; each additional person |
| 22 | marketplace premium factor: price level × `(1 + realGrowthBp / 10000)^t` |
| 23 to 31 | reserved |

Figures that do not depend on prices (applicable-percentage knots, Colorado brackets, caps) are in `ChargeLaw`, by year up to `L` and then constant.

### 3.3 `CI`: the year's inputs (`CI_REC = 24`)

`AGE_0, AGE_1` (attained at year end), `ALIVE_0, ALIVE_1`, `IRMAA_B_0, IRMAA_B_1, IRMAA_D_0, IRMAA_D_1` (dollars for the period), `MKT_BOTH, MKT_ONLY_0, MKT_ONLY_1` (months), `BENCH_0, BENCH_1, ENROLLED_0, ENROLLED_1` (nominal dollars a month this year), `HOUSEHOLD` (tax family size), `STATUS`, `FRACTION`, `IRMAA_TIER` (0 to 5); the rest reserved.

### 3.4 `CH`: the result (`CH_REC = 24`)

`TOTAL, IRMAA_B_0, IRMAA_B_1, IRMAA_D_0, IRMAA_D_1, PREMIUM, CREDIT, STATE_TAX, CLIFF_ROOM, FPL_RATIO, APPLICABLE_RATE, CONTRIBUTION, STATE_BASE, STATE_ADDITIONS, STATE_SUB_SS, STATE_SUB_RETIREMENT, STATE_TAXABLE`; the rest reserved. Dollar slots are the period's amounts except `CLIFF_ROOM` and `CONTRIBUTION`, which are annual.

## 4. IRMAA

### 4.1 The rule

In year `y`, with `M = CARRY.MAGI_2` and `S = CARRY.STATUS_2` (from the return for `y − 2`, `MAGI_IRMAA ÷ f`, already annual):

```
tier = 0
for k = 1..4:  tier += (M >  threshold[S][k])
               tier += (M >= threshold[S][5])
surcharge of person i = months(i) × (B[tier] + D[tier])       B[0] = D[0] = 0
```

The first four bounds are "greater than", the top one "greater than or equal to" (CMS fact sheet, primary). Married filing separately is not modelled; the engine has no such status.

`months(i)`: months of `y` inside the plan from `medicareFrom` while person `i` is alive. A person counts as alive for the whole year of death, as everywhere in the loop. Part D is added only when `medicarePartD` is true for the person (default true).

**Survivor.** With a death in year `d`, the return for `d` is joint. Years `d + 1` and `d + 2` look at `d − 1` and `d`, so they use the joint table; the single table first applies in `d + 3`.

**The first two years.** `MAGI_2` for `y = startYear` is the return for `startYear − 2`; for `startYear + 1` it is `startYear − 1`. They come from `household.priorMagi` (§9), loaded into `CARRY` at the start of each path with their status. An absent year gives tier 0 for the one year that needs it and the warning `prior_magi_missing`, only when somebody has Medicare in that year.

### 4.2 After the last published year

- Thresholds 1 to 4, single: `indexNearest(base(L), F(y), 1000)`. Joint: twice the single one.
- Threshold 5, single: 500,000 through 2027, then indexed the same way. Joint: 1.5 times the single one.
- Surcharges: `indexNearest(amount(L), F(y) × (1 + realGrowthBp / 10000)^(y − L), 0.10)`, `realGrowthBp` being the first person's `healthcare.realGrowthBp`. The published amounts are multiples of 0.10.

The Trustees' projection, as quoted by MOAA, has the standard premium rise about 7.0% a year to 2035. With `realGrowthBp` at 0 the surcharges are therefore understated; the form's help text says so. The projection is not an input.

### 4.3 Hand cases (2027 table, no inflation)

| Case | MAGI two years back | Table | Person-months | Tier | Surcharge |
| --- | --- | --- | --- | --- | --- |
| I1 | 224,000.00 | joint | 24 | 0 | 0 |
| I2 | 224,000.01 | joint | 24 | 1 | 24 × (83.70 + 15.40) = **2,378.40** |
| I3 | 300,000 | joint | 24 | 2 | 24 × (209.40 + 39.70) = **5,978.40** |
| I4 | 749,999.99 | joint | 24 | 4 | 24 × (460.60 + 88.30) = **13,173.60** |
| I5 | 750,000.00 | joint | 24 | 5 | 24 × (502.40 + 96.40) = **14,371.20** |
| I6 | 300,000 | joint | 16 (one turns 65 in September: 12 + 4) | 2 | 16 × 249.10 = **3,985.60** |
| I7 | 300,000, no Part D | joint | 24 | 2 | 24 × 209.40 = **5,025.60** |

I8, survivor: MAGI 150,000 in every year, death in 2030, tables held at 2027. 2031 and 2032: joint table, tier 0, 0. 2033: single table, 141,000 < 150,000 ≤ 177,000, tier 2, 12 × 249.10 = **2,989.20**.

I9, indexing to 2028 with 3% inflation and `realGrowthBp` 200: single thresholds 115,360 → 115,000; 145,230 → 145,000; 182,310 → 182,000; 218,360 → 218,000; 515,000. Joint 230,000; 290,000; 364,000; 436,000; 772,500. Factor 1.03 × 1.02 = 1.0506: B 87.9352 → 87.90, 219.9956 → 220.00, 351.951 → 352.00, 483.9064 → 483.90, 527.8214 → 527.80; D 16.20, 41.70, 67.20, 92.80, 101.30.

I10, partial first year: plan starts 2027-07, both on Medicare, prior MAGI for 2025 of 300,000 joint: 12 person-months × 249.10 = **2,989.20**. The MAGI is not divided by `f` again.

## 5. ACA marketplace premium and credit

### 5.1 Who is covered, and the premium

A person has marketplace cover in the months from `preMedicareFrom` (retirement) to the month before `medicareFrom` when the profile gives a `marketplace` block for them. Months of a year split into: both covered, only person 0, only person 1.

Per person, `benchmarkMonthlyCents` (the second-lowest silver plan) and `enrolledMonthlyCents` (the plan bought; absent = the benchmark) are today's prices **quoted at a stated rating age** `quotedAtAge`. In year `y`:

```
premium(i, y) = quote(i) × curve(ratingAge(i, y)) / curve(quotedAtAge(i)) × CT[22]
ratingAge(i, y) = age attained in y − 1, within 21 .. 64          (age on 1 January; 45 CFR 147.102)
```

The curve is the federal default. Colorado is not among the states with their own curve in the CMS table. For the listed exceptions the default curve is still used, with the warning `aca_age_curve_state`.

### 5.2 The credit

`MAGI = TO.MAGI_ACA ÷ f`. `FPL = CT[20] + CT[21] × (HOUSEHOLD − 1)`. `HOUSEHOLD` = filers alive this year plus `otherHouseholdMembers`. `ratio = MAGI ÷ FPL`.

```
eligible     = ratio ≥ 1  and  MAGI ≤ 4 × FPL          (current_law: exact dollars)
rate         = applicable percentage at `ratio` (linear inside a band)
contribution = rate × MAGI / 12                         (a month)
credit       = Σ over the three month groups g:  months(g) × max(0, min(enrolled(g), benchmark(g) − contribution))
net premium  = Σ months(g) × enrolled(g) − credit        ≥ 0
CLIFF_ROOM   = 4 × FPL − MAGI   when any covered month and the rule set has the cliff; else CLIFF_NONE
```

- **Year `y` uses the guidelines of `y − 1`**: the ones published by the first day of open enrollment (IRS Q&A, primary). The data file is keyed by coverage year so nobody has to shift it.
- Below 133% the band is flat; at 133% it steps up. That step is the law's.
- Form 8962 truncates the ratio to a whole percent. The engine does not: truncation would add a staircase of small jumps to `net`. The largest effect is one percentage point of the ratio on one band's slope. Listed in the module comment and the rules view.
- Below 100%: no credit and the full premium is charged. In an expansion state such as Colorado the household would usually be on Medicaid. The engine counts such path-years and warns `aca_below_poverty` (aggregate warning, same mechanism as `grossup_not_converged`). Medicaid is `NOT_MODELLED`.
- There is no repayment cap after 2025 (IRS Q&A, primary), so settling the credit on the year's actual MAGI, as here, is exact.
- Employer cover offered by a working spouse can remove eligibility. Not detected; the form's help text says to leave the block out in that case.
- Colorado's own premium assistance is not modelled (secondary sources only).

### 5.3 Rule sets

| Id | Bands |
| --- | --- |
| `current_law` | 2026: Rev. Proc. 2025-25. 2027 and later: Rev. Proc. 2026-26. Cliff at 400% |
| `enhanced_restored` | The 2021 to 2025 table in every year: 0% to 150%, 2% at 200%, 4% at 250%, 6% at 300%, 8.5% at 400% and above; no cliff. An illustration, labelled "not the law" |

**Did the enhanced subsidies lapse?** Yes. The IRS page (last reviewed 15 December 2026) describes the expansion as temporary for 2021 to 2025 and the limit for later years as 400%. The House passed a three-year extension (H.R. 1834); per secondary sources the Senate has not. Recheck before the build.

### 5.4 Hand cases (coverage year 2027, contiguous states)

Couple, FPL = 15,960 + 5,680 = 21,640; 400% = 86,560. Benchmark and enrolled 2,000 a month for both, 12 months (24,000).

| Case | MAGI | Ratio | Rate | Contribution a year | Credit | Net premium |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | 21,639 | below 1 | none | none | 0 | 24,000.00 |
| A2 | 21,640 | 1.00 | 2.15% | 465.26 | 23,534.74 | 465.26 |
| A3 | 54,100 | 2.50 | 8.66% | 4,685.06 | 19,314.94 | 4,685.06 |
| A4 | 70,000 | 3.2348 | 10.22% | 7,154.00 | 16,846.00 | 7,154.00 |
| A5 | 86,560.00 | 4.00 | 10.22% | 8,846.43 | 15,153.57 | 8,846.43 |
| A6 | 86,560.01 | above 4 | none | none | 0 | 24,000.00 |

A7, inside a band: MAGI 30,000, ratio 1.386322; rate 3.23 + (4.30 − 3.23) × (1.386322 − 1.33) / 0.17 = 3.584495%; contribution 1,075.35.

A8, cheaper plan: A3 with enrolled 1,200 a month. Benchmark − contribution = 2,000 − 390.42 = 1,609.58 > 1,200, so the credit is 14,400 and the net premium 0.

A9, one reaches Medicare on 1 June: 5 months both (2,000), 7 months person 1 only (950), MAGI 54,100. Contribution a month 390.4217. Credit 5 × 1,609.5783 + 7 × 559.5783 = 8,047.89 + 3,917.05 = **11,964.94**. Premium 16,650. Net **4,685.06**, the whole contribution, because each month pays the same twelfth.

A10, age curve: 950 a month quoted at 60 (2.714). Rating age 63 (2.952): 1,033.31. Rating age 64 (3.000): 1,050.11.

A11, partial first year from July (`f` = 0.5): period MAGI 27,050, annual 54,100. Net 6 × 390.4217 = **2,342.53**; credit 6 × 1,609.5783 = 9,657.47.

## 6. State income tax: Colorado

### 6.1 The rule

All amounts annual (`÷ f`), the resulting tax `× f`.

```
base       = TO.TAXABLE_INCOME                                     federal taxable income, after the standard and senior deductions
additions  = exempt interest × (1 − inStateMuniShare)
           + (AGI > 300,000 ? max(0, TO.STD_DEDUCTION − (joint ? 2,000 : 1,000)) : 0)     2026 on
for each living taxpayer i:
    share_i = SS_GROSS_i / Σ SS_GROSS                               (0 when there is none)
    ss_i    = TO.TAXABLE_SS × share_i
    ret_i   = PENSION_i + household pension / living people + TRAD_DIST_i − TRAD_PENALTY_i + ROTH_CONV_i
    cap_i   = age ≥ 65: 24,000;  55 to 64: 20,000;  under 55: 0      age at year end
    subSS_i = age ≥ 65: ss_i
              55 to 64: AGI ≤ (joint ? 95,000 : 75,000) ? ss_i : min(ss_i, cap_i)
              under 55: 0
    subR_i  = min(ret_i, max(0, cap_i − subSS_i))
taxable    = max(0, base + additions − Σ subSS − Σ subR)
tax        = schedule(taxable, y) with every rate less taborRateCutBp
```

Facts behind it are the Colorado Department of Revenue's Income Tax Guide and its topics page (primary): the base, the additions, both caps, the full Social Security subtraction at 65, the 55 to 64 rule from 2025, that any Social Security subtraction uses up the cap, that the Social Security amount is split by each spouse's gross benefits, that an unused cap does not pass to the spouse, and that penalized early distributions do not qualify.

Assumptions of the model, all stated in the rules view:

- **Conversions count** as qualifying distributions. The Department's page says the amount on federal line 4b is what qualifies, and a conversion's taxable part is on 4b. No Department text names conversions, and commercial guides disagree. The data file has `conversionsQualify: true` so one edit reverses it.
- A household pension is split equally between living people; each stream with an owner goes to that owner.
- `inStateMuniShare` is 0: all exempt interest is treated as from outside Colorado.
- Interest on US obligations is not subtracted, since the engine does not know a bond fund's holdings. This overstates the tax slightly.
- No Colorado credit, no part-year residency, no death-benefit subtraction under 55, no alternative minimum tax.
- The senior deduction is not added back. The guide's list of additions does not name it.
- Caps, income limits and brackets are fixed in nominal dollars. No source gives an index for them. Over 30 years this raises the real tax; it is the law as written, not an oversight.

### 6.2 The rate and TABOR

| Year | `current_law` | `flat_4_40` |
| --- | --- | --- |
| 2026 | 4.4% | 4.4% |
| 2027 on | 3.7% to 25,000; 4.2% to 100,000; 4.4% to 500,000; 7.4% to 750,000; 7.9% to 1,000,000; 8.4% above | 4.4% |

The same brackets apply to single and joint returns. Tax at the bracket ends: 925; 4,075; 21,675; 40,175; 59,925.

The graduated schedule is Amendment 87, passed on 3 November 2026, in the Department's 2027 withholding worksheet DR 1098 (primary for rates and brackets). A suit filed on 19 November 2026 is pending (secondary). `flat_4_40` exists for its outcome.

TABOR has two effects in life: refunds of surplus revenue and, in the past, temporary rate cuts. The engine assumes neither. The setting `taborRateCutBp` (0 to 100, default 0) lowers every rate in every year, floored at 0. A refund is not income, not a negative tax, and is listed in `NOT_MODELLED`.

### 6.3 Hand cases (2027 schedule)

S1. Joint, ages 67 and 62. Benefits 30,000 and 20,000, taxable 42,500 (85%). Pre-tax distributions 60,000 and 30,000. AGI 132,500. Standard deduction 33,200 + 1,700 = 34,900, senior deduction 6,000 (AGI below 150,000): federal taxable 91,600.
- Person 0: `ss` = 42,500 × 0.6 = 25,500, all subtracted; room 24,000 − 25,500 < 0, so nothing of the 60,000.
- Person 1: `ss` = 17,000; AGI above 95,000, min(17,000, 20,000) = 17,000; room 3,000.
- Taxable 91,600 − 25,500 − 17,000 − 3,000 = 46,100. Tax 925 + 21,100 × 4.2% = **1,811.20**. With `flat_4_40`: **2,028.40**.

S2, the 75,000 step. Single, 62, benefits 30,000 (taxable 25,500), wages 49,500, AGI 75,000, federal taxable 58,400. All 25,500 subtracted: 32,900 → 925 + 7,900 × 4.2% = **1,256.80**. With one dollar more of wages: 58,401 − 20,000 = 38,401 → 925 + 13,401 × 4.2% = **1,487.84**. The step is 231.04.

S3, the 300,000 addback. Joint, both under 65: 33,200 − 2,000 = 31,200 added at AGI 300,001, nothing at 300,000. At 4.4% that is 1,372.80.

S4, penalized withdrawal. Single, 57, pre-tax withdrawal 40,000 of which all is in the 10% base: `ret` = 0, nothing subtracted. Federal taxable 40,000 − 16,600 = 23,400; tax 23,400 × 3.7% = **865.80**. At 60: 3,400 × 3.7% = **125.80**.

S5, TABOR cut of 15 bp on S1: 25,000 × 3.55% + 21,100 × 4.05% = 887.50 + 854.55 = **1,742.05**.

S6, partial year: S1's amounts halved with `f` = 0.5 give **905.60**.

S7, 2026: S1's Colorado taxable income of 46,100 at 4.4% = **2,028.40** in both rule sets.

### 6.4 Adding a state

A module is a data file `tax/states/<code>.json`, a compile step and one `StateModule` in the registry, with sourced figures and hand cases. `STATE_MODULES` lists what exists; the rules view and the profile form read it.

## 7. Cliffs and the gross-up solver

### 7.1 What breaks today

`net(x)` drops by the whole remaining credit when `x` carries MAGI over 400%. Two faults follow in `planWithdrawalsWith`:

1. `net(total) ≤ TOL ⇒ take everything, short`. Past the cliff `net(total)` can be negative while a smaller `x` funds the year. A false failure.
2. When the root lies above the cliff, or the solver's bracket closes on an upward jump (the credit starting at 100% of the guideline), the result has `net > TOL` though it is right. `yearWithdrawals` then flags `NOT_CONVERGED`.

### 7.2 The change

`WithdrawalPlanner` gains `room` (the probe's `cliffRoom`), `roomLo`, `roomHi` and `xc`. `netAt` copies `p.probe.cliffRoom` into `p.room`. In both the target and the gross branch, once `net(lo) < −TOL` and `net(total)` are known (`lo` is 0 or `wd`):

```
if room(lo) ≥ 0 and room(total) < 0:                                 the limit lies between
    bracket (a, b) = (lo, total) with room(a) ≥ 0 > room(b)
    up to CLIFF_CALLS = 8 times:
        x = false position on room, Illinois halving, midpoint when outside (a, b)
        evaluate; move a (room ≥ 0) or b (room < 0)
        stop when 0 ≤ room(a) ≤ 0.01  or  b − a ≤ CASH_TOL / 2
    net(a) ≥ −TOL:  if |net(a)| ≤ TOL the answer is a, else solve on [lo, a]
    otherwise:      lo = a, hlo = net(a), and go on as before with total
net(total) ≤ TOL:  total
otherwise          solve(lo, hlo, total, net(total))
```

- To land on the good side, aim false position at `room = 0.005`, not 0.
- MAGI is continuous, piecewise linear and non-decreasing in `x`, so two to four calls usually suffice. Worst case 2 + 8 leaves 14 of the 24 calls to `solve`, and 11 when the `bracket_fill` order has used up to three secant calls first (its call at 0 is the solver's `net(0)` in a target year). v1 needed at most 10 in all. If a gate household or R5 reports `grossup_not_converged` with charges on, raise `ASSESS_MAX_CALLS` to 32 (one constant in `hooks.ts`; no v1 path reaches 24, so no digest moves) and record it. (Built: 48, and the solver halves its bracket after 10 trials; `docs/phase-5-plan.md` §7, A4. Since the fix round 100, below.)
- If the search stops early, a root in the gap `(a, b)` can be missed. The result is still funded and still an amount with `net ≥ 0`, so F4 holds.
- When no amount funds the year the hook still takes everything, as in v1 (`withdrawal_short` requires it), even if stopping at the limit would leave a smaller shortfall. The year has failed either way.
- The gross branch with `room(wd) < 0` has no limit ahead and is unchanged.

`solve` itself does not change. F4 stays the only promise: the smallest amount **found** with `net ≥ 0`, or `|net| ≤ TOL`.

**After the Phase 5 review** (engine 2.0.1). Colorado's steps joined the limit of the credit, and the search moved behind the first solution, so that a year that lies below every step costs no extra call:

```
x = net(total) > TOL ? solve(lo, total) : total
ahead = the steps with room(lo) ≥ 0
while room(x) < 0 for one of them:
    room = the smallest room of the steps ahead            its zero is the first step
    a = the largest amount with room(a) ≥ 0, by the false position above on [lo, x]
    net(a) ≥ −TOL:  the answer is a when |net(a)| ≤ TOL, else solve on [lo, a]
    otherwise:      lo = a; the step is behind
the answer is x
```

`CH.STATE_ADDBACK_ROOM` and `CH.STATE_SS_ROOM` hold the two rooms, `CLIFF_NONE` when a step costs nothing: no state module, or nobody from 55 to 64 with benefits above the 20,000 cap. `ASSESS_MAX_CALLS` is 100: 5 calls, 8 for each of three steps, and two solves of 35. In 4,000 random household-years placed around the steps, no year was paid by any of 400 smaller amounts along the order (`withdrawals.sweep.test.ts`).

**After the last check** (engine 2.0.2). The poverty line, below which there is no credit, is a fourth step (`CH.POVERTY_ROOM` = MAGI − the guideline). A withdrawal crosses it downward when it sells at a loss, and then loses the whole credit. Two cases:

- Above the line at `lo` and below it at `x`: the search above finds the step like any other.
- Below it at both, with an income that rises over the line and falls again between them (gains are sold first, then losses): up to 7 evaluations climb toward the most income in between and stop at the first amount above the line. If that pays the year, the answer is `solve(lo, it)`; otherwise `lo` moves there and the line is a step ahead.

`ASSESS_MAX_CALLS` is 132 (20 for the bracket search, 7 for this, 8 for each of four steps, two solves). Over 6,000 random households (69,469 years, 16,879 of them with charges above 100 dollars; the order `bracket_fill` left out) no year has a smaller amount, among 200, that also pays it; before, one had, and withdrew 21,401 dollars more than it needed. Not covered: an income that dips below the line and is above it again at `x` shows no step, so an amount before the dip can be missed. None was met.

### 7.3 Convergence flag

`EngineHooks.planWithdrawals` returns `boolean` instead of `void`: true when the year ended inside the tolerance, at 0, at the rule's own `wd`, at `total`, or on a closed bracket (`p.converged === 1`). `yearWithdrawals` uses `!returned` in place of its own reconstruction from `decision.gross`, and still requires `withdrew && surplusLeft` to flag. A boolean is not a boxed double, so the allocation rule holds. A surplus left by a jump is saved by `saveSurplus` as today.

The `withdrawal_short` invariant stays: with the change above the hook never leaves money while short.

The stub order (`orderWithdrawals` in `testing/stubs.ts`) must return the boolean too. Any other order built in Phase 5 (bracket filling, proportional) reuses `planWithdrawalsWith` with its own `fillTiers`, so it inherits this.

### 7.4 Hand cases

With the stub `net(x) = x − N − 0.1x − (x > 50,000 ? 15,000 : 0)`, `room = 50,000 − x`, `TOL` as in the code:

| Case | N | Total | Expected |
| --- | --- | --- | --- |
| K1 | 40,000 | 60,000 | `net(total)` = −1,000, yet x = 40,000 / 0.9 = **44,444.44** funds the year. v1 answers 60,000 and a shortfall |
| K2 | 45,000 | 80,000 | `net(50,000)` = 0: **50,000** (within the search's 0.01 of room) |
| K3 | 46,000 | 80,000 | `net(50,000)` = −1,000, so above: 0.9x = 61,000, **67,777.78** |
| K4 | 46,000 | 60,000 | No amount works: `net(60,000)` = −7,000. Take **60,000**, short by 7,000 |

End to end, real functions, tax year 2027, price level 1. Single, 62, Colorado, retired, only a pre-tax account, no other income, no penalty (over 59½), benchmark and enrolled 1,100 a month for that year. FPL 15,960, limit 63,840.

K5. Need 50,000, account 64,500.
- Everything (64,500): federal 5,492.00, Colorado 1,046.80, premium 13,200 → `net` = −5,238.80. v1's rule would call the year failed.
- At the limit (63,840): federal 1,280 + 34,440 × 12% = 5,412.80; Colorado taxable 63,840 − 16,600 − 20,000 = 27,240, tax 1,019.08; contribution 10.22% = 6,524.45; `net` = +883.67. So the root is below.
- Between 61,600 and 63,840 the slope is 1 − 0.12 − 0.042 − 0.1022 = 0.7358. x = 63,840 − 883.672 / 0.7358 = **62,639.03**. There: federal 5,268.68, Colorado 968.64, net premium 6,401.71, credit 6,798.29. Sum with the need 62,639.03.

K6. Need 60,000, account 200,000.
- At the limit `net` = −9,116.33; just past it −15,791.87, a drop of 6,675.55.
- Above 68,625 the slope is 1 − 0.22 − 0.042 = 0.738 and x = **84,589.84**: federal 9,499.26, Colorado 1,890.57, premium 13,200.00.

K7 to K9. The 300,000 step: couple of 67 and 66 in 2027, everything in one IRA, no other income, IRMAA and ACA off.
- Federal, in the 24% bracket: 37,098 + 0.24 (x − 254,850). Colorado: 4,075 + 0.044 (x − 160,600). Above 300,000 the addback of 34,600 costs 1,522.40 more (K8).
- K7. Need 241,300: 0.716 x = 214,242.60, x = **299,221.51**, for an IRA of 299,999, of 300,025 to 301,325 (each a failed year before) and of 2,000,000 (301,347.77 before).
- K9. Need 242,500: 300,000 is not enough, so the year goes past the step, above 302,000.

K10 and K11, the poverty line, with stubs. Outside the credit 12,000 more is due; `net(x) = 0.9x − N − (no credit ? 12,000 : 0)`.
- K10. Income 20,000 − x/2, the line at 16,000: the credit is lost past x = 8,000. N = 7,000: **7,777.78** (21,111.11 before). N = 7,500: 8,000 leaves only 7,200, so 19,500 / 0.9 = **21,666.67**.
- K11. Income 10,000 + x/2 up to x = 20,000, then falling as fast: above the line from 12,000 to 28,000. N = 18,000: **20,000**. N = 25,000: **27,777.78**. N = 9,000: **12,000**, where the credit begins (10,000 would do with it). N = 26,000: 28,000 leaves 25,200, so 38,000 / 0.9 = **42,222.22**.

### 7.5 Tests that assume a smooth `net`

Keep the monotonicity property test, but state its domain: charges off. Add a property with charges on: over 2,000 random years, the result is funded whenever any of 200 sampled amounts along the order is funded.

## 8. Data files

All under `packages/retirement/data/`, imported statically, listed in `manifest.json` with SHA-256, source and retrieval date. Each has `verification` marks in the form of `FigureVerification`. `taxData.ts` conventions apply: `.strict()`, rates in basis points as integers here, dollars as plain numbers.

```jsonc
// tax/irmaa.json
{ "years": { "2027": {
    "standardPartB": 209.40,
    "thresholds": { "single": [112000,141000,177000,212000,500000], "mfj": [224000,282000,354000,424000,750000] },
    "partB": [83.70,209.40,335.00,460.60,502.40],
    "partD": [15.40,39.70,64.00,88.30,96.40] }, "2026": { … } },
  "indexing": { "step": 1000, "topFrozenThrough": 2027, "topJointRatioBp": 15000, "surchargeStep": 0.10 },
  "verification": { … } }

// tax/aca.json
{ "povertyByCoverageYear": { "2026": { "contiguous": { "one": 15650, "each": 5500 } },
                             "2027": { "contiguous": { "one": 15960, "each": 5680 },
                                       "AK": { "one": 19950, "each": 7100 }, "HI": { "one": 18360, "each": 6530 } } },
  "ruleSets": { "current_law": { "cliffRatioBp": 40000, "bandsByYear": { "2026": [ … ], "2027": [
        { "fromBp": 0, "toBp": 13300, "startBp": 215, "endBp": 215 },
        { "fromBp": 13300, "toBp": 15000, "startBp": 323, "endBp": 430 },
        { "fromBp": 15000, "toBp": 20000, "startBp": 430, "endBp": 678 },
        { "fromBp": 20000, "toBp": 25000, "startBp": 678, "endBp": 866 },
        { "fromBp": 25000, "toBp": 30000, "startBp": 866, "endBp": 1022 },
        { "fromBp": 30000, "toBp": 40000, "startBp": 1022, "endBp": 1022 } ] } },
                "enhanced_restored": { … no cliffRatioBp } },
  "ageCurve": { "21": 1000, … "64": 3000 },
  "statesWithOwnCurve": ["AL","DC","MA","MN","MS","OR","UT"],
  "verification": { … } }

// tax/states/CO.json
{ "code": "CO", "name": "Colorado",
  "ruleSets": { "current_law": { "2026": [[0,440]], "2027": [[0,370],[25000,420],[100000,440],[500000,740],[750000,790],[1000000,840]] },
                "flat_4_40":  { "2026": [[0,440]] } },
  "retirement": { "fromAge": 55, "cap": 20000, "fullAge": 65, "fullCap": 24000,
                  "ssFullAgi": { "single": 75000, "mfj": 95000 }, "conversionsQualify": true },
  "deductionAddback": { "fromYear": 2026, "agiOver": 300000, "keep": { "single": 1000, "mfj": 2000 } },
  "verification": { … } }
```

- A year table that ends holds its last entry for later years. Alaska and Hawaii have no 2026 figure here; the loader raises `TaxDataError` for a run that needs one (plan start 2026 in those states).
- Later guidelines: `indexNearest(value(L), F(y), 10)`. The published values are multiples of 10; the rounding is the model's own.
- The CMS table also has a New Jersey column, but it is headed "Small Group", so New Jersey is not in the list.
- Copy the 21 to 64 curve from the CMS PDF by script, not by hand.
- `data/README.md` runbook gains: November, CMS fact sheet; July or August, the applicable-percentage revenue procedure; January, ASPE guidelines (for the next coverage year); January, the Colorado guide and DR 1098.

`dataVersion` moves to a new value and `DATA_CHECKSUM` with it. Stored runs keep theirs; `409 engine_changed` in `getRunPath` already handles them.

## 9. Profile, settings and the resolver

### 9.1 `RetirementProfileDoc` v2 (`packages/shared/src/retirement/profile.ts`)

```ts
priorMagi: z.record(z.string().regex(/^\d{4}$/), z.object({ filingStatus: TaxFilingStatus, magiCents: PlanCents }).strict())
  .refine((r) => Object.keys(r).length <= 10, "at most 10 years").default({}),
otherHouseholdMembers: z.number().int().min(0).max(10).default(0),
spending.healthcare: {
  …v1 fields,
  marketplace: z.object({ p1: MarketplaceQuote.optional(), p2: MarketplaceQuote.optional() }).strict().default({}),
  medicare: z.object({ enrollment: z.enum(["at_65", "at_retirement"]).default("at_65"), partD: z.boolean().default(true) }).strict().default({}),
}
MarketplaceQuote = { benchmarkMonthlyCents: PlanCents, enrolledMonthlyCents: PlanCents.optional(), quotedAtAge: int 21..64 }
```

`priorMagi` is keyed by tax year so it stays right as the plan start moves. MAGI here is AGI plus tax-exempt interest; the form says which lines of the return.

`at_retirement` is for someone whose employer's plan is primary past 65: `medicareFrom = max(month of 65, retirementMonth, startMonth)`. It moves the Medicare cost window too, which is right, since that person has not started paying for Medicare.

### 9.2 `RunSettings` v2 (`settings.ts`)

```ts
charges: z.object({
  irmaa: z.boolean().default(true),
  aca: z.enum(["off", "current_law", "enhanced_restored"]).default("current_law"),
  stateTax: z.boolean().default(true),
  stateRuleSet: RuleSetId.default("current_law"),       // tax.ts's bounded id; the resolver checks it against the state's module
  taborRateCutBp: bp(0, 100).default(0),
}).strict().default({})
```

An unknown `stateRuleSet` for a state is a resolver error, `state_rule_set_unknown`, so moving the household shows on the form. `shared` cannot import the engine, so the list of state modules and rule sets is a constant in shared, `STATE_TAX_MODULES = { CO: ["current_law", "flat_4_40"] }`, and an engine test asserts it equals the data files.

### 9.3 `SimInput` v2 (`input.ts`)

- `household.priorMagi: Array<{ year, filingStatus, magiCents }>`, ascending, at most two (`startYear − 2`, `startYear − 1`), and `household.otherMembers`.
- `spending.healthcare[]`: `medicarePartD: boolean`, `marketplace?: { benchmarkMonthlyCents, enrolledMonthlyCents, quotedAtAge }`. The resolver writes the enrolled amount explicitly.
- `settings` is `RunSettings` v2.

### 9.4 `resolve.ts`

Beside the healthcare block (R8): build the new fields and these warnings with `warn(code, path, message)`.

| Code | When |
| --- | --- |
| `prior_magi_missing` | IRMAA on, someone has Medicare in `startYear` or `startYear + 1`, and the return two years before is absent. Names the year |
| `marketplace_missing` | ACA on, someone retires before 65, and has no quote. "Premiums for these months are only what the pre-Medicare amount holds" |
| `marketplace_double_count` | A quote exists and (`includedInBase` is true or `preMedicareAnnualCents` > 0). Asks to check, does not block |
| `state_tax_not_modelled` | State tax on and no module: "Income tax of *state* is not part of this plan" |
| `aca_age_curve_state`, `aca_illustrative_rules`, `state_schedule_disputed` | As named; the last for CO `current_law` while the suit is pending (flag `disputed` in the data file, mirrored in `STATE_TAX_MODULES`) |

`healthcare_zero` is not raised when a quote exists.

## 10. Results, schema versions and upgrades

### 10.1 `YearRow` in `YearTable` v2

```ts
charges: z.object({
  irmaaPartB: z.array(Cents), irmaaPartD: z.array(Cents),        // per person
  irmaaTier: int, irmaaMagi: Cents.optional(),                    // look-back MAGI; absent when unknown
  marketplacePremium: Cents, premiumTaxCredit: Cents,
  stateTax: Cents,
  total: Cents,                                                   // = ΣB + ΣD + premium − credit + stateTax
  aca: z.object({ months: int, povertyRatioBp: int, applicableBp: int.optional(), magiLimit: Cents.optional() }).strict().optional(),
  state: z.object({ code, base, additions, socialSecuritySubtraction, retirementSubtraction, taxable }).strict().optional(),
}).strict().optional()
```

`charges` is absent in an upgraded v1 table: absent means "not modelled", which a row of zeros would not say. `state` is absent when no module ran. `aca` is absent in a year with no covered month. `preStart` gains `charges: Cents.optional()`.

`premiumTaxCredit` is positive and subtracted. Cents are made to add up with `addUp` on `total`, largest part first, as for the tax parts.

Engine side: `YR.OTHER_CHARGES` stays the record's total. `PathDetail` gets `charges: Float64Array(years × CH_REC)` and copies of `CI.IRMAA_TIER` and the look-back MAGI, filled in `recordFlows`. `toYearTable` reads them. `referenceKit.engineCsvRows` adds the columns at the end, so existing column order holds.

`deflateYearRow` rebuilds rows field by field: add `charges` (all flows, deflated at `cpiStart`; the `magiLimit` and `irmaaMagi` too, the latter with this year's level and labelled so).

Year table columns for the web and CSV (`apps/web/src/lib/retirementTable.ts`), after the federal tax group: IRMAA (B and D together), Marketplace premium, Premium tax credit, State tax, Charges total. The row's detail panel shows the tier, the look-back MAGI, the percent of poverty, the room below the limit, and the Colorado lines. When `charges` is absent the group's cells read "not modelled".

### 10.2 `SimSummary` v2

```ts
charges: z.object({
  irmaa: z.boolean(), aca: z.enum([...]),
  stateTax: z.object({ state: z.string(), modelled: z.boolean(), ruleSet: z.string().optional() }).strict(),
  lifetimeIrmaaRealP50: Cents, lifetimeMarketplaceNetRealP50: Cents, lifetimeStateTaxRealP50: Cents,
  lifetimeTotalRealP50: Cents,
}).strict().optional()
```

`lifetimeTaxesRealP50` stays federal only and is labelled "Federal tax". Medians of parts do not add up to the median of the total; the page says so.

`PATH_SCALAR` (`state.ts`) gains `IRMAA_REAL`, `ACA_NET_REAL`, `STATE_TAX_REAL`, accumulated in `endYear` next to `taxesReal` with the same `/ c0`. In the first drawdown year they include the pre-start months, as federal tax does.

### 10.3 Series and database

The comparison page and the conversion search need all taxes and charges per path. Add one `SimRunSeriesKind`, `lifetime_charges_real_cents` (`i64le`): lifetime IRMAA, net marketplace premium and state tax. Federal tax stays in `lifetime_tax_real_cents`; a caller adds the two by path index.

`packages/db/src/schema/retirement.ts` checks the kind and its encoding with two CHECKs, so this takes a migration. No other table changes: documents are jsonb and `sim_run.input_schema_version` exists. Old runs have no such series; readers treat it as absent, not as 0.

`FanSeries` does not change for this area and stays at version 1 unless another area changes it.

### 10.4 Upgrades (F10)

| Function | v1 → v2 |
| --- | --- |
| `upgradeProfileDoc` | Parse v1 with a frozen `RetirementProfileDocV1`; add `priorMagi: {}`, `otherHouseholdMembers: 0`, empty `marketplace`, default `medicare`. The numbers move only through state tax and IRMAA |
| `upgradeRunSettings` | Add the default `charges` block, all on (C13) |
| `upgradeSimInput` (new) | `charges: { irmaa: false, aca: "off", stateTax: false }`, `priorMagi: []`, `otherMembers: 0`, `medicarePartD: true` |
| `upgradeSimSummary` (new) | Version only; `charges` absent |
| `upgradeYearTable` (new) | Version only; rows without `charges` |

Every v1 schema is kept, unexported from the package index, as the literal it is now, and each upgrade is pure and total on v1. Upgrades never write back: `sim_run.input` and its hash stay as frozen.

Scenario overrides are RFC 7396 patches over the profile. The new keys merge without change, and `mergePatch.ts` already refuses a patch that touches `schemaVersion`. `diffPatch` must compare against the **upgraded** base, or every v2 default would look like an edit. Test this with a stored v1 profile and a v1 scenario patch.

Callers to move from `.parse` to the upgrade function:

| File | Now |
| --- | --- |
| `packages/db/src/services/retirementRuns.ts` | `SimSummary.parse`, `SimInput.parse` (twice), `YearTable.parse` of a stored row |
| `retirementStore.ts`, `retirementScenarios.ts`, `retirementProfile.ts` (same directory) | Already use `upgradeProfileDoc` and `upgradeRunSettings`; no change |
| `apps/worker/src/jobs/retirementSimulate.ts` | `SimInput.safeParse(begun.input)`: a queued v1 run at deploy time. Its data version differs, so it already ends as `data_version_changed`; upgrade anyway so the reason is that one and not `bad_input` |

Writes keep strict v2 parsing.

### 10.5 "Not modelled" and the rules view

`tax/notModelled.ts`: `state_irmaa_aca` goes. In its place: `irmaa_appeal`, `medicaid`, `aca_subsidy_details` (whole-percent truncation, employer offers, state assistance), `state_details` (the assumptions of §6.1), `tabor_refunds`. Test K8 in `notModelled.test.ts` pins the old entry; it changes for this stated reason.

`RetirementRulesView` gains a `charges` section: this year's tiers, bands, guideline, the state module or its absence, and each figure's source and mark, built in `tax/rulesView.ts`.

### 10.6 With the other Phase 5 areas

Reconciled with `optimizers.md` by the lead; `docs/phase-5-plan.md` binds both:

- Version 2 of each document is raised **once**, in the first Phase 5 build step, with every area's fields. `ENGINE_VERSION` becomes `2.0.0` when the first number-changing piece lands.
- One migration carries this file's series kind, `ending_deferred_real_cents` and `plan_study`.
- The conversion search with "IRMAA-aware ceilings" (spec) reads `CT` slots 10 to 19. The threshold that will judge year `y`'s MAGI is year `y + 2`'s, unknown in `y`; a search must use year `y`'s, and leave a margin if it wants safety. Its objective is after-tax ending wealth (`optimizers.md` §2.1), which already carries every federal tax and charge a path paid; success is the other choice.
- `planWithdrawals` now returns a boolean (§7.3), which every order must do.

## 11. Suites that change, and why

| Suite | Effect | Reason |
| --- | --- | --- |
| `src/node/golden.test.ts` (T41, six digests) | None expected | Charges are off in `buildSimInput`'s default settings. A moved digest is a bug in the off switch |
| `reference/fixtures/r1` to `r4`, sheets, `independent/` | Expected values unchanged; inputs upgraded with charges off | They pin v1's federal and market arithmetic. All four have `state: "CO"`, so the switches must be explicit in `testing/referenceScenarios.ts` |
| New `r5` (§12) | Added | The gate: the independent calculator agrees with charges on |
| `hooks`/`assess`/`loop` unit tests | `Assessment` literals; the drawdown baseline case | §2.2, §2.3 |
| `withdrawals/*.test.ts` | K1 to K4; boolean return | §7 |
| `loop.properties.test.ts` | Identity gains charges; the funded-if-fundable property | §2.2, §7.5 |
| `tax/notModelled.test.ts`, `rulesView`, `data` and manifest tests | Entries, files, checksums | §8, §10.5 |
| Shared `profile`, `settings`, `input`, `results`, `freeze` tests | v2 shapes, upgrades; a new hash for new inputs | §9, §10. The v1 fixtures stay as upgrade inputs |
| `apps/api/src/retirement.test.ts`, db service tests, `apps/web` fixtures | v2 documents; one stored v1 run still opens | §10.4 |
| Zero-allocation and `gate.test.ts` timing | Run with charges on and off | §3.1, §13 |

## 12. Reference scenario R5

Fixed model, no sampling, like R1. A couple in Colorado, plan start 2027-01, both retired. Person 0 born in 1963-05 (64 in 2027, Medicare from 2028-05), person 1 born in 1965-09 (62, Medicare from 2030-09). Fixed deaths: person 0 in 2036, person 1 in 2042. A pre-tax account each, one taxable account, one Roth account. Benefits from 67. Constant inflation 2.5%, `realGrowthBp` 200. Quotes at each one's age, enrolled below the benchmark. `priorMagi` for 2025 and 2026 above the first joint threshold. One conversion in 2029 large enough to cross 400% and to raise a surcharge in 2031. Amounts are the builder's to choose so that all of these occur:

1. a year solved below the 400% limit, one just at it, one above it;
2. the month split of 2028 (4 months both, 8 only person 1) and of 2030;
3. surcharges in 2028 from `priorMagi` (2026) and in 2031 from the conversion;
4. the joint IRMAA table in 2037 and 2038 and the single one in 2039;
5. Colorado's 55 to 64 rule on both sides of 95,000, then the 65 rule.

`reference/independent/` gains `irmaa.ts`, `aca.ts`, `stateCo.ts`, transcribed from a sheet `sheets/r5.md` that states the figures and sources. They import nothing from `src/` and read no file in `data/`, like `law.ts`. The independent solver is plain bisection over a list of intervals split at the 400% limit, a different method from §7.2 on purpose. Tolerances are those of R1.

A second fixture, `r5-off`, is R5 with the charges off. It must equal a v1-style run of the same plan, which shows the switch does nothing else.

## 13. Cost

`chargesInto` adds two short loops over people, one over at most 6 bands and one over 6 brackets to each `assess`; the cliff search adds up to 8 calls in years that straddle the limit, which are at most the years before 65. No run time is claimed here. Measure before and after with the F13 harness, all charges on, for R5's plan at 10,000 paths, and record it in the plan document: the Phase 5 grids are sized from it. If `assess` grows by more than a quarter, compute the Social Security shares once in `yearCharges`.

## 14. Build order for this area

`docs/phase-5-plan.md` turns these steps into lanes and binds where the two differ.

1. Data files, loaders, `verification` marks, manifest; `irmaa.ts`, `aca.ts`, `co.ts`, `charges.ts` as pure functions with §4.3, §5.4, §6.3. Nothing calls them.
2. Shared v2 schemas and all upgrade functions (with the other areas' fields), callers of §10.4, the migration.
3. `Assessment`, `CARRY`, `PP`, `yearCharges`, `preStartYear`, the `net` change, with stubs. T41 and R1 to R4 must pass unchanged here.
4. The solver change with K1 to K6.
5. Resolver and warnings; year table, summary, series; rules view.
6. R5 and the independent calculator, written by someone who has not read `tax/charges/`.
7. Web form fields, columns, labels; checked at desktop width and at 390 px.

## 15. Figures, sources and marks

Retrieved 2026-12-24. SHA-256 prefixes are of the bytes downloaded; the builder records full hashes in the manifest from their own download. The CMS, ASPE and IRS files gave the same hashes on a second download; the two Colorado web pages did not, because they are generated per request, so for those the manifest records `sha256: null` with a note, as `federal-2027.json` does for IR-2026-136.

Read again independently by the lead on 2026-12-24 and equal to this file: both IRMAA years with the wording of the bounds, both applicable-percentage tables, the 2026 guidelines for all three areas, DR 1098's six brackets, Colorado's 55 to 64 and 65 rules with the apportionment and the 300,000 addback, and the end of the repayment caps. Every case of §4.3, §5.4 (A1 to A9, A11), §6.2's bracket ends, K5 and K6 was recomputed with a separate script and agrees to the cent

| Figure | Source | Mark |
| --- | --- | --- |
| IRMAA 2027: thresholds, B and D amounts, bounds' wording, standard premium 209.40 | CMS fact sheet, `www.cms.gov/newsroom/fact-sheets/2027-medicare-parts-b-premiums-deductibles` (`c9892eaf…`) | primary |
| IRMAA 2026: standard 202.90; single 109/137/171/205/500 thousand, joint 218/274/342/410/750; B 81.20, 202.90, 324.60, 446.30, 487.00; D 14.50, 37.50, 60.40, 83.30, 91.00 | CMS fact sheet, `…/2026-medicare-parts-b-premiums-deductibles` (`e2ed00d1…`) | primary |
| Thresholds rounded to 1,000 and indexed by CPI-U; top tier frozen through 2027, indexed from 2028; joint top 150% of single | retirementadvisorpro.com; irmaagroup.com (quoting §1839(i)) | secondary |
| Exact base period and rounding of the joint top threshold | none reached | unverified |
| Look-back return's filing status decides the table | incomelaboratory.com; irmaagroup.com | secondary |
| Part B projection 209.50 (2027) to 360.60 (2035); help text only | MOAA quoting the 2026 Trustees Report | unverified (one source) |
| Applicable percentages 2026: below 133% 2.10; 3.14 to 4.19; 4.19 to 6.60; 6.60 to 8.44; 8.44 to 9.96; 9.96 | Rev. Proc. 2025-25, `www.irs.gov/pub/irs-drop/rp-25-25.pdf` (`ba950034…`) | primary |
| Applicable percentages 2027 (§5.3, §8) | Rev. Proc. 2026-26, `www.irs.gov/pub/irs-drop/rp-26-26.pdf` (`b3ce6c8c…`) | primary |
| 100% to 400% range, end of the 2021 to 2025 expansion, no repayment cap after 2025, which year's guideline, ACA MAGI | IRS "Questions and answers on the premium tax credit" | primary |
| No extension enacted; House passed H.R. 1834 | taxpayers.net; legis1.com | secondary |
| Enhanced table | Form 8962 instructions for 2025, Table 2 (`f4ac86ad…`) | primary |
| Guidelines 2026 (coverage 2027): 15,960 + 5,680; Alaska 19,950 + 7,100; Hawaii 18,360 + 6,530 | ASPE poverty guidelines page (`aa844e60…`) | primary |
| Guidelines 2025 (coverage 2026): 15,650, 21,150 for two, + 5,500 | ASPE 2025 computations page (`d4eda6ab…`) | primary |
| Age curve | CMS "State Specific Age Curve Variations" PDF, `statespecagecrv053117.pdf` (`08b09f28…`) | primary; dated 2017, no later one found |
| Rating age is the age at issue or renewal | 45 CFR 147.102 as quoted by search from ecfr.gov and the 2013 edition on gpo.gov | secondary |
| Guidelines and percentages after 2027 | the model's own projection | not a sourced figure |
| HSA pays Medicare premiums from 65, not ordinary marketplace premiums | IRS Publication 969 | primary |
| Colorado base, additions, 300,000 addback and 1,000/2,000 limits | Individual Income Tax Guide, `tax.colorado.gov/individual-income-tax-guide` (`3bc357f4…`) | primary |
| Colorado subtractions: ages, 20,000/24,000, 75,000/95,000, order, apportionment | `tax.colorado.gov/income-tax-topics-social-security-pensions-and-annuities` (`851b15a8…`) | primary |
| Colorado 2026 rate 4.4% | Kiplinger; AARP | secondary |
| Colorado 2027 schedule | DR 1098 (11/17/26), `tax.colorado.gov/sites/default/files/2026-11/DR_1098_2027.pdf` (`afd0c3ac…`) | primary (a withholding form, not the statute) |
| One schedule for all statuses | DR 1098 uses one table; businessfoundry.com | secondary |
| Brackets not indexed | Baker Tilly; forvis | secondary |
| Caps and AGI limits not indexed; senior deduction not added back; conversions qualify | absence from the Department's pages; commercial guides disagree on conversions | unverified |
| Suit against Amendment 87 pending | Colorado Sun; Denver Gazette | secondary |
| Pension cap bills: SB25-136 postponed indefinitely; HB26-1062 not found enacted | leg.colorado.gov as quoted by search | secondary; HB26-1062's end unverified |

Refused by the network, so search was used instead: `www.ecfr.gov` (through its redirect), `www.federalregister.gov`, `leg.colorado.gov`, `uscode.house.gov`, `www.govinfo.gov`, `www.law.cornell.edu`, `www.kff.org`; `www.ssa.gov` answered 403.

## 16. Questions for the owner

Each has a default, so none blocks the build.

1. **Colorado's 2027 rates.** Default: the graduated schedule, with the flat rate as a choice while the suit is open.
2. **Roth conversions and the Colorado subtraction.** Default: they qualify. A tax adviser or the Department should confirm; it matters to the conversion search.
3. **IRMAA after retirement or a death.** Default: no appeal, so up to two years may be overstated.
4. **Saved scenarios change** when charges come on, because state tax and surcharges are now counted. Default: on, with a note on the first page view after the update.
5. **Medicaid below the poverty line.** Default: the full premium is charged and a warning shown, which is the cautious side.
