# Phase 6: polish

Design for the last phase of the spec: reports with the Sankey, OFX/QFX import, PWA install, the scheduled restore test, performance, and what Phases 1 to 3 left behind. Precedence: the spec, then the phase plans, then this file. Amounts in examples are integer cents unless they carry a decimal point.

Hand cases marked **[seed]** use `seedPlanFixture` (`packages/db/src/test/planSeed.ts`): today 2026-10-13, plan start 2026-08.

## 0. Decisions and spec conflicts

| # | Decision |
| --- | --- |
| P1 | Reports read the ledger through the same function as the plan grid, extended with filters. There is no second definition of "actual". |
| P2 | The Sankey has a hub, "Money in", between income categories and buckets. The spec writes "income → buckets → categories"; money is fungible, so direct links from each paycheck to each bucket would be invented. |
| P3 | OFX goes through the CSV ingest path with `source = "csv"` and its own id scheme, `ofx:`. No new transaction source. |
| P4 | An OFX file travels as base64 in a JSON body, because the header decides the encoding and the request guards accept JSON only. |
| P5 | Backup status reaches the app as a read-only mount of `backups/status`, not through a database table: a restore would overwrite a table with old state. |
| P6 | Performance work is query sharing first. The measurements in §5 show that the slow pages load the same data twice; no index fixes that. |

Conflicts to flag to the owner:

- **OFX phase.** The spec's data-source table says Phase 3, its build list says Polish. The Phase 3 plan already chose Polish.
- **Restore test "into a throwaway container".** Built as a throwaway *database* on the same server (Phase 1 decision 72), because a container needs the Docker socket, which is root on the host. Kept. It proves the file decrypts and restores; it does not prove a restore onto a new server.
- **OFX sources.** The OFX specification itself could not be fetched (§8). Field names come from an open-source parser that cites the specification's section numbers.

## 1. Reports

### 1.1 The shared base

Extend `loadCategoryActuals(db, lo, hi)` in `packages/db/src/services/plan.ts`; do not copy it.

```ts
export interface LedgerFilter { accountIds?: readonly string[]; tagIds?: readonly string[] }
export async function loadCategoryActuals(db: DbOrTx, lo: IsoDate, hi: IsoDate, filter?: LedgerFilter): Promise<ActualInput[]>
export function ledgerFilterSql(filter?: LedgerFilter): SQL | undefined   // new, in planScope.ts
```

`loadGoalNets` and `loadUncategorized` are private today: export them and give them the same `filter`. `ledgerFilterSql` returns

```sql
transaction.account_id = any($accounts)
and exists (select 1 from transaction_tag x where x.transaction_id = transaction.id and x.tag_id = any($tags))
```

with each half present only when its list is non-empty. Several tags mean *any of them*. A tag belongs to the transaction, so it applies to every split line. Use `exists`, never a join: a row with two selected tags must count once.

What a figure contains, all inherited:

| Case | Rule |
| --- | --- |
| Split | Each line counts in its own category; the parent does not count. |
| Transfer (`is_transfer`) | Out, except legs in a savings goal's linked account, which are that goal category's actual (`assignGoalNets`). |
| Refund | Reduces its category (`bucketSign`: income +1, others −1). |
| Off-budget account | Out, except rows in `household_setting.investment_income_category_id` (`onBudgetOrFeedCategory`). |
| Pending | In, as on the plan page. |
| Hidden category | In the totals and listed, marked hidden. |
| Uncategorized | In no bucket. Always shown on its own line, never silently dropped. |

**Equality rule.** With no filter and a range of whole calendar months, for every category *c*, bucket *b* and month *m*:

- report(c, m) = the grid cell's actual;
- Σ report(c in b, m) = `MonthSummaryResult.actual[b]` from `getPlan`;
- report uncategorized(m) = `MonthSummaryResult.uncategorized`.

A database test asserts it over `seedPlanFixture` and over a seeded random ledger with splits, refunds, pending rows, off-budget rows and goals. A second property: accounts partition the ledger, so the figures of single-account reports add up to the unfiltered one. Tags do not partition it; do not assert that.

**Filters and the plan.** With a filter the equality does not hold and the page says "Filtered: figures differ from the plan page". Selecting an off-budget account keeps the plan scope (usually no rows); the response sets `offBudgetSelected: true` and the page explains why it is empty.

### 1.2 Range and comparison windows

Input is `from` and `to`, inclusive dates. Limit: 132 months (ten years plus one for the comparison year). `to` may be later than today; future-dated rows count, as in the grid.

`packages/shared/src/reports.ts` (new, pure):

```ts
export function comparisonWindows(from: IsoDate, to: IsoDate, today: IsoDate): {
  basis: DateRange;         // the part of the range that is compared
  previous: DateRange; yearAgo: DateRange; partial: boolean;
}
```

1. `end = min(to, today)`; if `from > today`, `end = to`. `partial = end < to`. `basis = [from, end]`.
2. If `from` is a first of month and `to` a month end, the range is *k* whole months: `previous = [addMonths(from, −k), e]`, where `e` is `addMonthsClamped(end, −k)` when partial, else the month end of `addMonths(to, −k)`.
3. Otherwise *n* = days in `basis`; `previous` is the *n* days that end the day before `from`.
4. `yearAgo` shifts `from` by −12 months and `end` the same way as in step 2.

The displayed amount is always the full range (equality rule). The change uses `basis`, so a month in progress is compared with the same days of the month before.

```ts
changeCents = basisCents − previousCents
changeBp = previousCents > 0n ? truncDiv(changeCents * 10000n, previousCents) : null   // null shows "new" or "n/a"
```

| Case | today | from..to | previous | yearAgo |
| --- | --- | --- | --- | --- |
| Month in progress | 2026-10-13 | 10-01..10-31 | 2026-09-01..09-13 | 2025-10-01..10-13 |
| Complete month | 2026-10-13 | 09-01..09-30 | 2026-08-01..08-31 | 2025-09-01..09-30 |
| Clamp | 2026-03-30 | 03-01..03-31 | 2026-02-01..02-28 | 2025-03-01..03-30 |
| Leap year | 2024-06-01 | 02-01..02-29 | 2024-01-01..01-31 | 2023-02-01..02-28 |
| Odd range | 2026-10-13 | 10-04..10-10 | 2026-09-27..10-03 | 2025-10-04..10-10 |

The leap row is why a complete month uses the target month's end and not a clamped shift of `to`.

### 1.3 Spending by category and payee

`GET /api/reports/spending`, `groupBy=category|payee`, `buckets` default `bills,spending` (savings is not consumption; it can be ticked).

- **Category.** Rows: category, bucket, group, `amountCents`, `count`, `previousCents`, `yearAgoCents`, both changes, and `months[]`. A net refund stays negative and sorts last. Categories with activity only in a comparison window are listed with 0.
- **Payee.** The same lines grouped by `transaction.payee_id`; null is "No payee". Goal transfer legs have no payee and form the line "Transfers to goals". The payee total equals the category total for the same buckets, filters and range (test).
- **Share.** `shareBp` = amount ÷ Σ of positive amounts, so a refund cannot push a share past 100 %.

**[seed]** October 2026, default buckets:

| Row | Oct | Sep 1–13 | Change |
| --- | --- | --- | --- |
| Rent | 180000 | 180000 | 0 |
| Groceries | 54500 = 35000 + 21000 − 1500 | 30000 (Sep 3) | +24500, 8166 bp |
| Dining | 20000 = 12000 + 8000 | 25000 (Sep 10) | −5000, −2000 bp |
| Fuel | 5500, of which 2500 pending | 0 (first charge Sep 20) | +5500, n/a |
| Netflix | 1649 | 1549 | +100, 645 bp |
| Old Hobby (hidden) | 0 | 2000 | −2000, −10000 bp |
| **Total** | **261649** = bills 181649 + spending 80000 | **238549** | +23100, 968 bp |

Uncategorized: 1 row, 4500. No row of the seed is dated after 2026-10-13, so basis = full range. Filter Visa: Dining 8000, Fuel 2500, uncategorized 4500; the card payment (30000) is a transfer and is absent.

A click on a row opens `DrillPanel`. `listTransactions` takes `categoryId` and `planScope`; add `tagIds`, `accountIds` and `payeeId` (`null` for "No payee") where missing, through the same `ledgerFilterSql`, so the list and the figure agree.

### 1.4 Income, spending and savings rate

`GET /api/reports/income-spending`: one entry per calendar month.

```
spent     = bills + spending
kept      = income − spent          (saved to goals or left in the account)
rateBp    = income > 0 ? truncDiv(kept × 10000, income) : null
goals     = actual.savings          (shown beside it; already inside kept)
```

The rate for a period is computed from its sums, never as a mean of monthly rates. Edge months cut by the range carry `partial: true`; so does the current month. Pre-tax payroll deductions are not in the ledger, so the page says "of take-home income". Uncategorized rows are not in the rate; a month with any shows a marker with the amount.

**[seed]**

| Month | Income | Spent | Kept | Rate |
| --- | --- | --- | --- | --- |
| Aug | 0 | 7000 | −7000 | null |
| Sep | 500000 | 189548 + 74000 = 263548 | 236452 | 4729 |
| Oct | 250000 | 181649 + 80000 = 261649 | −11649 | −465 |
| Sep–Oct | 750000 | 525197 | 224803 | 2997 |

The mean of the two rates would be 2132, which is wrong: the test asserts 2997.

### 1.5 Cash-flow Sankey

`GET /api/reports/cash-flow` returns nodes and links already balanced; the browser only draws. Pure function `buildSankey(actuals, uncategorized, categories)` in `shared/src/reports.ts`.

For each category take its bucket-direction amount *a* over the whole range.

| Condition | Side | Link |
| --- | --- | --- |
| income, a > 0 | in | category → hub |
| income, a < 0 | out | hub → "Income reversals" → category |
| other bucket, a > 0 | out | hub → bucket → category |
| other bucket, a < 0 | in | "Refunds" (bills, spending) or "From savings" (savings) → hub, named per category |
| uncategorized net signed < 0 / > 0 | out / in | hub → "Uncategorized" / "Uncategorized income" → hub |
| Σin > Σout | out | hub → "Left over" for the difference |
| Σout > Σin | in | "From balances" → hub for the difference |

Zero amounts make no node. Invariants, asserted in cents before the response is sent: Σ into the hub = Σ out of the hub; every bucket node's inflow = Σ its categories. A failure is a 500 with a logged error, not a slightly wrong chart.

A bucket node shows Σ of its *positive* categories. When a category in it is negative, the node's label carries the net figure too, so it can be matched with the plan page. To stay readable, the 12 largest categories per bucket get nodes and the rest become "Other (n)", summed exactly; the CSV has every category.

**[seed]** October: in = Paycheck 250000. Out = bills 181649 (Rent 180000, Netflix 1649) + savings 30000 (50000 − 20000) + spending 80000 (54500 + 20000 + 5500) + uncategorized 4500 = 296149. "From balances" = 46149. September: out = 189548 + 50000 + 74000 = 313548; "Left over" = 186452.

Refund case (unit): income 1000; Groceries 300; Clothing −50. In = 1000 + 50 = 1050; out = 300 + left over 750 = 1050. The spending node shows 300, net 250.

Opposite uncategorized rows net before they are drawn; the count and both gross sums are in the response.

### 1.6 Net worth over time

`GET /api/reports/net-worth`: one point per month end in the range, plus today as the last point when the range reaches it. Per account, the newest `balance_snapshot` on or before the date (carry forward).

| Band | Accounts |
| --- | --- |
| Cash | checking, savings |
| Taxable / Pre-tax / Roth / HSA | `isInvestmentAccountType` by `tax_treatment` |
| Other investments | investment types with `tax_treatment = none` (529) |
| Property | asset |
| Debts | `isDebtAccountType` |

A band is decided by account type, not by sign: an overdrawn checking account is negative cash, as in `netWorthBreakdown`. A credit balance on a card is a positive debt band. Positive and negative values are stacked separately, with net worth as a line. Rule: Σ bands = net worth for every point, and today's point = `netWorth(db, today).todayCents`.

- **Closed accounts.** Today's point leaves them out (existing rule). There is no closing date in the schema. A past point counts a closed account up to its last activity, the later of its last snapshot and its last transaction: carrying it further would keep a closed account's money for ever. `latestBalances(db, asOf, false)` in `dashboard.ts`, used for the dashboard's year-ago figure, does carry it; apply the same rule there so both agree. The audit's fix a6-text-rules-accounts-07 (closing an account must not change what the household was worth while it was open) stays, and its tests stay green unchanged.
- **Accounts that start later** simply appear; the response lists `startedAccounts` per point so a jump can be explained.
- **Tag filter.** A balance has no tags. The page disables the tag filter here and says why. This is the one report where the spec's "every report filters by tag" cannot apply; flag it.

Query: `account cross join month_ends cross join lateral (… order by date desc limit 1)`. Measured in §5: 6 ms for 120 months × 12 accounts.

**[seed]** 2025-10-31 to 2026-09-30: cash 350000 = 150000 + 200000, every month. 2026-10-13: cash 620000, debts −45000, net 575000. Case for closed: an account with last snapshot 2026-03-10 of 5000 and `closed = true` is in the points up to 2026-02-28 and out from 2026-03-31.

### 1.7 Subscription cost

`GET /api/reports/subscriptions`. Two different figures, never mixed:

- **Run rate now:** `listSubscriptions(db).totalYearlyCents`, the same number as the Subscriptions page.
- **Paid:** per calendar year and per month, −Σ `transaction.amount_cents` of rows linked by `recurring_id` to an outflow item without `transfer_account_id`, `is_transfer = false`, whatever the item's status except `suggested` and `dismissed`. Cancelled items stay in the years they were paid. Trend = paid in the last 12 complete months against the 12 before. Fewer than 24 months since the first linked charge gives `null`, "not enough history".

Per item: first charge, last charge, paid per year, and price change = last charge − first charge. Filters apply to the linked rows; the run rate filters by `recurring.account_id` and ignores tags.

**[seed]** Run rate: Rent 180000 × 12 + Netflix 1549 × 12 + Internet 7999 × 12 + Car Insurance 45000 × 4 = 2160000 + 18588 + 95988 + 180000 = 2454576 a year, 204548 a month. Paid in 2026: 360000 + 3198 + 7999 + 0 = 371197. Netflix price change +100. The gym and Spotify are suggestions and are absent.

The existing definition of "subscription" includes rent. The report offers the same list with a category filter, so the household can look at the Netflix kind alone (open question 2).

### 1.8 API contract

`packages/shared/src/api.ts`, bounded shapes only (the request guard refuses loose ones):

```ts
export const ReportQuery = z.object({
  from: IsoDateInput, to: IsoDateInput,
  accountIds: UuidList.optional(),   // new in wire.ts: comma-separated, at most 50, duplicates removed
  tagIds: UuidList.optional(),
});
```

Refusals: `to < from` 400 `validation`; over 132 months 400 `range_too_long`; unknown account or tag 404. Service: `packages/db/src/services/reports.ts`; routes: `apps/api/src/routes/reports.ts`, registered in `app.ts` with `resolveToday`. Read-only, so viewers may use them. Each response repeats the resolved filter, `today`, and the comparison windows.

### 1.9 CSV export

`GET /api/reports/<name>.csv`, same query, same service call, so the file equals the page. `Content-Disposition: attachment; filename="meridian-spending-2026-10-01-2026-10-31.csv"` (the name is built from an enum and dates only). UTF-8 with BOM, CRLF, `Cache-Control: no-store`.

`packages/shared/src/csvWrite.ts`:

```ts
export type CsvCell = { text: string } | { cents: bigint } | { int: number } | { date: IsoDate } | null;
export function writeCsv(header: readonly string[], rows: Iterable<readonly CsvCell[]>): string
```

- `text`: pass through `sanitizeText`; if the first non-space character is one of `= + - @ ＝ ＋ － ＠` or the text starts with tab, CR or LF, prefix `'`. Then quote always and double inner quotes.
- `cents`, `int`, `date`: formatted by our code, unquoted, no prefix. `-1234n` is `-12.34`, a number. A type, not a regular expression, decides what is a number, so a payee called `-12.34` is text and gets the prefix.

| Input | Output |
| --- | --- |
| text `=HYPERLINK("http://x")` | `"'=HYPERLINK(""http://x"")"` |
| text ` +1 555` | `"' +1 555"` |
| text `Trader Joe's, #4` | `"Trader Joe's, #4"` |
| text `-12.34` | `"'-12.34"` |
| cents −1234 / 5 | `-12.34` / `0.05` |

Known limit: a file opened in Excel and saved again may lose the protection. The README says so.

### 1.10 Web

- `/reports` with five tabs, added to `NAV_LINKS` after "Cash flow", with a `REPORT_LINKS` list on the pattern of `INVESTMENT_LINKS` and `pageTitle`.
- One `ReportFilters` bar: presets (this month, last month, this year, last 12 months, custom), accounts, tags. The state lives in the URL query, so a report can be bookmarked and the CSV link is the same query.
- `EChart.tsx` registers only `LineChart` and four components. Register `SankeyChart`, `BarChart` and `LegendComponent` too. Option builders go into `reportOptions.ts`, pure and unit-tested. Colours from `seriesColor`; names through `escapeHtml`.
- Every chart has its table under it, which is also the accessible form. On 390 px the Sankey is replaced by the table by default, with a button to show it.
- Values cross to ECharts as dollars in floats for drawing only; labels are formatted from the cents.

## 2. OFX and QFX import

### 2.1 Input and limits

QFX is OFX with vendor elements (`INTU.BID` and similar), which are ignored. Parser: `packages/shared/src/ofx.ts`, pure, no dependency. An XML library is the wrong tool: 1.x is not XML, and an XML library brings entities and DTDs.

```ts
export function parseOfx(bytes: Uint8Array): OfxFile      // throws OfxError { code, message }
```

| Limit | Value | On excess |
| --- | --- | --- |
| File | 5,000,000 bytes (6,666,668 base64 characters; fits `BODY_LIMIT.csvImport`) | `too_large`, "download a shorter date range" |
| Nesting | 32 | `malformed` |
| Elements | 1,000,000 | `too_large` |
| Statements in a file | 50 | `too_large` |
| Rows in a statement | 20,000 | `too_large` |
| Leaf value | 2,000 characters | cut |
| FITID | 255 characters | row error |

### 2.2 Encoding

1. BOM: UTF-8 or UTF-16 wins.
2. The first 2,048 bytes, read as Latin-1, hold the header. `<?xml … encoding="…"?>` or `<?OFX OFXHEADER="200"` means 2.x: use the XML declaration's encoding, default UTF-8.
3. `OFXHEADER:100` means 1.x. Read the keys tolerantly: spaces after the colon, all on one line, or line ends of CR only all occur. `ENCODING:UTF-8` gives UTF-8. `USASCII` uses `CHARSET`: `1252` or absent gives windows-1252, `ISO-8859-1` or `8859-1` gives latin1, `NONE` gives step 5.
4. No header at all but an `<OFX>` element: step 5, with a warning.
5. Try UTF-8 with `fatal: true`, else windows-1252.

Only these encodings are allowed; anything else is `unsupported_encoding`. When a declared UTF-8 body does not decode, fall back to windows-1252 with a warning. `SECURITY` or `COMPRESSION` other than `NONE` is refused.

Test bytes: `CAF\xC9` with CHARSET 1252 gives `CAFÉ`; the bytes `43 41 46 C3 89` with CHARSET 1252 give `CAFÃ‰`, which is what the file said (the preview shows the text, so the household sees it).

### 2.3 Tokenizer

One forward scan with an index, no regular expression over the body, so the time is linear.

1. Find `<`. Read a tag name `[A-Za-z0-9._]{1,64}` with an optional `/`. Upper-case it. Attributes are skipped. A `<` that starts no tag is text.
2. `<!DOCTYPE`, `<!ENTITY`: refuse the file (`malformed`). `<!-- -->` is skipped. `<![CDATA[ … ]]>` is text; an unclosed one is `malformed`.
3. Text up to the next tag, trimmed. A start tag followed by non-empty text is a **leaf**, closed or not. A start tag followed by another start tag is an **aggregate**. An empty leaf in 1.x (`<MEMO>` and then `<NAME>…`) looks like an aggregate: keep a set of known leaf names, for which an empty value is stored.
4. An end tag closes the nearest open aggregate of that name; aggregates left open inside it are closed with it. An end tag that matches nothing is ignored.
5. Entities: `&amp; &lt; &gt; &quot; &apos; &nbsp;` and numeric ones up to U+10FFFF, decoded once. Unknown ones stay as text (`AT&T` is common). NUL and control characters go through `sanitizeText`.

The tree is a `Map<string, Node[]>` per aggregate, never a plain object, so an element called `__PROTO__` is only a name.

Refused files: a request (`SIGNONMSGSRQV1`), which can hold a password, with `ofx_request` and without storing it; a file with no statement, `no_statement`. `STATUS` with `SEVERITY` `ERROR` in a statement is reported with its sanitized message.

**A file cut short** (changed by the review). A tree may hide that the file ends early: a cut position is missing, a cut amount `-277.57` reads as `-277.5`. So the reader keeps the names of the aggregates still open at the end. A statement that is one of them is refused (`cut_short`), in the preview and by the commit. An investment statement is also refused when the file ends early and its list of securities is missing or cut. A file cut after its last whole statement is read, with a warning.

### 2.4 Values

**Dates.** `YYYYMMDD[HHMMSS[.XXX]][[offset:TZ]]`. Take the first eight digits as written. Converting to UTC would move `20261001230000[-7:MST]` to October 2; the bank's own calendar date is October 1. The time is kept nowhere. Invalid or outside 1900 to 2199: row error.

**Amounts.** `^[+-]?(\d{1,15})?([.,]\d{1,8})?$` with at least one digit. A comma is a decimal separator, except before exactly three final digits: `1,500` can be fifteen hundred or one and a half, so it is a row error (changed by the review; the same for units and prices). More than two decimals are accepted when the rest is zeros (`-277.5700` is −27757); otherwise row error `sub_cent`, except in `UNITS` and `UNITPRICE`, which are `parseFixed8`. The cap is `MAX_INPUT_CENTS`. `1,234.56` does not match and is a row error, not a guess.

**Currency.** `CURDEF` other than USD refuses the statement (`currency`); a row with a `CURRENCY` aggregate whose `CURSYM` is not USD is a row error. `ORIGCURRENCY` is shown as a note.

### 2.5 Bank and card statements

`STMTRS` (with `BANKACCTFROM`) and `CCSTMTRS` (with `CCACCTFROM`), rows from `BANKTRANLIST/STMTTRN`, to the existing `MappedRow`:

| MappedRow | From |
| --- | --- |
| date | `DTPOSTED` |
| amountCents | `TRNAMT` as signed |
| description | `NAME`, else `PAYEE/NAME`, else `MEMO`, else `TRNTYPE` |
| memo | `MEMO` when not used above, then `CHECKNUM` as "Check 1234" |
| externalId | §2.6 |

A `DEBIT` with a positive amount or a `CREDIT` with a negative one is counted and warned about, not flipped. The preview has the CSV mapper's "flip signs" switch for the bank that gets it wrong. Rows after today are errors. `BANKTRANLISTP` (pending) is ignored: a file is never a complete view of pending items.

`LEDGERBAL`: when the account has no feed, the preview offers "Record the balance of ⟨date⟩" and writes it with `writeReportedBalance(…, "csv")`. For a debt account the preview shows the balance as it would be stored and the household confirms the sign.

### 2.6 Identity and duplicates

A FITID is unique within one account at one institution, not beyond. `transaction` is unique by (account_id, external_id), so `ofx:<FITID>` is enough.

- Add schemes `"ofx"` and `"ofx0"` to `csvIdScheme` in `packages/shared/src/csv.ts`. Within a scheme ids decide; across schemes content decides. That is the existing rule in `findSameTransactions`, so a row from the feed or a CSV file is recognised by amount, date (at most `DUPLICATE_MAX_DAYS` = 5) and description, and gets an alias instead of a second row.
- **Missing or repeated FITID.** The same FITID twice with the same date, amount and name is one row. The same FITID with different content: each such row, and each without a FITID, gets `ofx0:<sha256 of date|amount|name|memo|ordinal>`, with a warning.
- **Banks that renumber.** Some banks give new FITIDs in a later download. A new `ofx:` row is a *suspect* when the ledger has a row in the same account with the same date, amount and normalized description, whose `ofx:` id is not in this file although its date lies within `DTSTART` to `DTEND`. The file claims to be complete for that range, so the old id was replaced. Match one to one; suspects are recorded as aliases, not imported. The preview lists them with "import anyway".
- **A CSV file with other days** (added at the gate). Between file formats `findSameTransactions` asks for the same day. A row of a CSV file whose day the statement covers, and that no row of the statement is by its day, is there under another one: a new row of the same amount, a strongly similar text and at most 5 days away is a suspect too.
- **Another day is never proof** (changed by the review; it replaces the point above and the feed's 5 days for these files). An alias is given only for the same day, the feed's purchase or posting day. Another day, at most 5 away, makes a suspect, one to one and nearest first, among the ledger's rows inside the statement's range that no row of the file is by its day. For a ledger row outside the range the pair is a suspect only if both are alone: no other row of that amount and text within 5 days, in the ledger or in the file. A pending feed row that the statement has with a tip is a suspect. A CSV file after a statement follows the same rules against the statement's rows, with the same "import anyway".
- **Ids used again** (added by the review). Some banks number each file from 1. A row under a known id is the bank's correction when its day is at most 5 days off and at most one of day, amount and text changed; it updates the row, the preview counts it as changed, and undo puts it back. Anything else is another purchase: it gets `ofx0:<sha256 of id|date|amount|text>` and a warning. Two limits: the same amount and text within 5 days under a used id reads as a correction of the date; and a deleted row leaves nothing to compare, so its id stays known and the row stays out.
- **Corrections.** Rows with `CORRECTFITID` are listed under "Corrections", with the ledger row they name, and are not imported. The household edits the row. A `CORRECTACTION` without `CORRECTFITID` is an ordinary row; real banks send it.

Cases (one account):

| Ledger | File | Result |
| --- | --- | --- |
| feed −4500 on 10-12 AMAZON | FITID A1, −45.00, 10-13, AMAZON | suspect, 0 new |
| feed coffee −450 on 10-01 to 10-05 | range 10-04..10-08, coffee −4.50 on each day | 2 aliases, 3 new |
| `ofx:1` coffee −450 on 09-01 | FITID 1, −77.00, 10-01, SHOES | new under an `ofx0:` id, warning |
| `ofx:1` taphouse −4000 on 10-01 | FITID 1, −48.00, 10-01, TAPHOUSE | changed to −4800 |
| `ofx:F1` coffee −450 on 10-01 | F1 and F2, both −4.50 on 10-01, COFFEE | F1 known, F2 new: F1 is in the file |
| `ofx:F1` coffee −450 on 10-01 | range 09-15..10-15, only F9, −4.50, 10-01, COFFEE | F9 suspect, 0 new |
| `ofx:F1` coffee −450 on 10-01 | range 10-02..10-15, F9 dated 10-02 | new: another date |
| empty | F1 twice, −4.50 COFFEE and −9.00 LUNCH | two rows, `ofx0:` ids, warning |

### 2.7 Investment statements

`INVSTMTRS`, with securities from `SECLIST` joined on (`UNIQUEID`, `UNIQUEIDTYPE`): `TICKER`, `SECNAME`, and `cusip` when the type is CUSIP. Output is the existing `MappedPosition` and `MappedTrade`, so securities, lots, prices and ledger links work unchanged.

**Positions**, one per `INVPOSLIST/*/INVPOS`, dated by `INVSTMTRS/DTASOF`:

- quantity `UNITS`, price `UNITPRICE`, value `MKTVAL`. Bond prices are often per 100, so value is never recomputed from price; `amountMismatch` gives a warning, and the price is dropped when it is off.
- `POSTYPE` SHORT, and `POSOPT`: row errors. The preview then says that the total will not match the statement, and commit needs `acceptIncomplete: true`.
- `AVGCOSTBASIS` is ignored (cost unknown): the sources do not settle whether it is per share or a total.
- Cash: `INVBAL/AVAILCASH` becomes a cash position. Brokers may also list the sweep fund as a position. When a cash-type position exists, the preview asks which one to use instead of adding both. A non-zero `MARGINBALANCE` or `SHORTBALANCE` is shown and not added.

**Trades** from `INVTRANLIST`, date `DTTRADE`, amount from `TOTAL`:

| Element | kind | Sign of amount |
| --- | --- | --- |
| BUYSTOCK, BUYMF, BUYDEBT, BUYOTHER | buy | − |
| SELLSTOCK, SELLMF, SELLDEBT, SELLOTHER | sell | + |
| INCOME, INCOMETYPE DIV, CGLONG, CGSHORT | dividend | + |
| INCOME, INTEREST | interest | + |
| REINVEST | reinvest_combined (dividend + reinvest pair) | +, − |
| SPLIT | split, `NUMERATOR`/`DENOMINATOR` | 0 |
| TRANSFER | transfer_in / transfer_out by `TFERACTION` | 0 |
| INVEXPENSE, MARGININTEREST | fee | − |
| INVBANKTRAN | by `STMTTRN`: INT → interest; FEE, SRVCHG → fee; else cash_in / cash_out by sign | own sign |
| JRNLFUND, JRNLSEC | skip (between sub-accounts) | |
| RETOFCAP, BUYOPT, SELLOPT, CLOSUREOPT, `SELLSHORT`, `BUYTOCOVER`, INCOME MISC | error `unsupported`, listed with their amounts | |

- Quantity is |`UNITS`| and the sign of the amount follows the element, not the file: whether a sale's `UNITS` is negative is not settled by our sources. A `TOTAL` with the opposite sign is forced, with a warning. The exception is INCOME: a negative `TOTAL` is kept as a reversal, with a warning, because OFX states a sign for every total. (The CSV mapper forces it unless the text says reversal.)
- `feeCents` = `COMMISSION` + `FEES` + `TAXES` + `LOAD`.
- `externalId` = `ofx:<FITID>`; for REINVEST `:div` and `:buy` are added, as `csvid:` rows do. Order within a day: splits first, then file order.
- `CGLONG` and `CGSHORT` lose their nature (§6, S6); the raw description keeps it.

Case (the sample statement in the `ofxtools` tests, attributed there to the specification): `UNITS` 100, `UNITPRICE` 50.00, `COMMISSION` 25.00, `TOTAL` −5025.00 gives buy, 100 shares, fee 2500, amount −502500; check 100 × 5000 + 2500 = 502500. A `REINVEST` of 2 units at 10.00, `TOTAL` −20.00 gives dividend +2000 and reinvest −2000, quantity 2.

**A security the file does not name** (added by the review). Without its `SECLIST` entry a trade has only a number. A stored trade keeps its security and text; a new one takes the security of a stored trade of the same file with the same number, if there is one.

**The same trade from another source.** `investment_txn` is unique by external id only. An account imported by CSV and then by OFX would hold every buy twice, which doubles its lots. Add `findSameTrades` to `investmentTxns.ts`, used by `upsertInvestmentTxns` for both kinds of file: a new row is the same as an existing row of *another id scheme* (or a manual row) with equal account, date, type, security, quantity and |amount|, one to one. It is skipped and counted as `alreadyThere`. Case: CSV has two equal buys on one day and OFX has three: two match, one is new.

### 2.8 Service, routes, undo

- `IMPORT_LOG_KINDS` gains `ofx` (the Drizzle list and the shared enum; the column has no database CHECK, so no migration). `UpsertInvestmentTxnsInput.source` becomes `"csv" | "ofx"`; `investment_txn.source` already allows it. `transaction.source` and holdings stay `csv`.
- `POST /api/import/ofx/preview` `{ fileBase64 }`: statements with index, kind, masked account ("…1234"), range, currency, row counts, first 200 rows, warnings, errors, and `suggestedAccountId`. Nothing is written.
- `POST /api/import/ofx/commit` `{ fileBase64, statementIndex, accountId, flipSigns, importSuspects, setBalance, cashChoice, acceptIncomplete, choices }`. One statement per call; each has its own log row and its own undo.
- **Account suggestion.** `stats.ofxKey` = sha256 of kind, `BANKID` or `BROKERID`, and `ACCTID`. The latest log row with this key that was not undone gives the account. Choosing another account needs a confirmation in the page. Bank statements go to non-investment types and investment statements to investment types; otherwise 400 `wrong_account_type`.
- Commit follows the CSV pattern: `import_log` first (`rawPayload = { fileBase64, statementIndex, accountId, … }`), one transaction, error recorded on failure, `recurring.detect` queued. The two kinds of content of an investment statement (trades, positions) commit together.
- **Undo.** Rename `undoCsvImport` to `undoImport` and dispatch by kind. Bank rows of kind `ofx`: the existing code. Trades: delete the rows with this `import_log_id`, their derived ledger rows (`ownedLedgerTwin`), and rebuild the account's lots once. If any row was edited by hand, 409 `edited_rows` with the count, unless `force: true`. Positions: before `replaceHoldingSnapshot`, store the rows and balance it replaces in `rawPayload.before`; undo restores them. If a later import changed the same date, 409 `superseded`. This gives CSV positions and trades an undo too, which they lack. Everything is audited. Undo also puts back the bank rows and trades the import changed, unless something changed them since (added by the review; the former values are in `rawPayload.before`). Split lines and lot picks that a change had dropped do not come back.
- Pages: `ImportPage` gets an "OFX / QFX" tab (`components/import/OfxImport.tsx`), and the navigation entry "Import CSV" becomes "Import".

`postMessage`, `eval` and HTML rendering are not involved: all file text is displayed as text after `sanitizeText`.

### 2.9 Fixtures

Hand-written, no real data, in `packages/shared/src/__fixtures__/ofx/`: SGML with unclosed leaves; SGML on one line; CR-only; XML 2.x; windows-1252; UTF-8 with BOM; card; investment with SECLIST; repeated FITIDs; corrections; request file. Hostile: 40 levels deep; `<!ENTITY`; unclosed CDATA; 5 MB of `<`; `__PROTO__`; truncated in the middle of a tag. The 5 MB cases finish in under 2 s.

## 3. PWA install

**Exists:** service worker with `registerType: "prompt"`, the "Reload to use it" notice and its hourly and on-focus check (`lib/swUpdate.ts`), a navigation deny list for `/api`, no `runtimeCaching`, a manifest with one SVG icon. The update flow is complete; do not rebuild it.

**Missing, to build:**

1. **Icons.** `icon-192.png`, `icon-512.png` (purpose `any`), `icon-maskable-512.png` (the mark within the central 80 %, full-bleed background), `apple-touch-icon.png` 180 × 180, opaque. Render them once from `icon.svg` with headless Chromium and commit them; no new dependency. Keep the SVG entry.
2. **Manifest.** `id: "/"`, `start_url: "/"`, `scope: "/"`, `lang: "en"`.
3. **`index.html`.** `theme-color`, `description`, `<link rel="apple-touch-icon" href="/apple-touch-icon.png">`.
4. **Offline.** The shell loads from the precache and the app shows its unreachable notice. Text: "Can't reach Meridian. Check that you are on the home network or connected to Tailscale." with Retry. No stale figures are shown: a balance of unknown age is worse than none. W1 already fixes the notice that stays after the API is back.
5. **Never cache financial data.** Set `Cache-Control: no-store` for every `/api` response in one `onSend` hook in `app.ts`; today routes set it one by one. No query persister and no `localStorage` for API data. Two tests: a config test that `runtimeCaching` is absent, and a browser test that, after the dashboard and the plan were opened, no Cache Storage entry has a URL under `/api`.
6. **Settings > Install.** Shown when not in `display-mode: standalone`. When the browser sent `beforeinstallprompt`, a button; on iOS the sentence "Share, then Add to Home Screen".

A service worker needs a secure context, so the phone must trust the certificate. With Caddy's internal CA its root has to be installed on the phone; with a Tailscale certificate it does not. The README gets both paths. Test on a real phone is the owner's.

Signing out clears the query cache already in memory; there is nothing on disk to clear.

## 4. Scheduled restore test

### 4.1 Schedule

In `backup.sh --nightly`, after the nightly backup attempt:

```sh
restore_check_due() {   # true when no check succeeded in this UTC month
  ok_at=$(status_epoch restore-check-ok)
  [ "$ok_at" -eq 0 ] || [ "$(date -u -d "@$ok_at" +%Y%m)" != "$(date -u +%Y%m)" ]
}
```

If the backup succeeded (exit 0, or 3: made but not copied) and a check is due, run `sh /restore-check.sh`. A failed check is still due, so it is repeated every night until one passes. A container that was off on the first of the month catches up on its first night.

`restore-check.sh` records `restore-check` as today and, on success, also `restore-check-ok`, so a later failure does not erase when a restore last worked. The nightly loop writes `restore-check-since` once, when the file does not exist, and never again. A manual run counts. Before restoring, drop databases that match `${RESTORE_CHECK_PREFIX}*` older than a day: a killed check leaves a full copy behind. `restore.sh` names them with a timestamp, which gives the age; match exactly the prefix plus 14 digits (`date -u +%Y%m%d%H%M%S`) and nothing else.

`--health` additionally fails when `restore-check` says `failed`, or when no check has succeeded for `BACKUP_RESTORE_CHECK_MAX_AGE_DAYS` (default 40) counted from the last success or, when there is none, from `restore-check-since`. Not from `started`: that file is rewritten at every container start, so a server restarted once a month would never be overdue. The Phase 1 rule stays: a status that cannot be read is not healthy.

### 4.2 In the app

- `deploy/services.yml`, service `web`: `./backups/status:/backup-status:ro` and `BACKUP_STATUS_DIR=/backup-status`. Only the status folder: the web container must not see backup files. `backup.sh` runs with `umask 077`, and the web runs as `node`, so the status folder becomes 0755 and its files 0644 (three places in `backup.sh` set modes: `chmod 700 "$ROOT" "$STATUS"` in `--nightly`, the loop over directories in `run_backup`, and `record`, whose temporary file is 0600 under the umask; `restore-check.sh` has its own `record`, and a manual run through `docker compose exec` is root); `$ROOT`, `daily` and `monthly` stay 0700. The files hold times, file names and error texts. Check that `BACKUP_COPY_CMD` output is not written there; today only a count is.
- `apps/api/src/lib/backupStatus.ts`: reads the known names only, at most 4 KB each, `<epoch> <text>`, text through `sanitizeText`. A missing folder gives `{ configured: false }`.
- `GET /api/system/backups` (signed-in members): `{ configured, state, lastBackup, lastFailure, offsite: "ok"|"failed"|"off"|"unknown", restoreCheck: { at, ok, text }, lastRestoreOk, problems[] }`. The state is computed at request time from the ages, so a dead backup container shows as overdue, not as its last good status.
- Settings gets a "Backups" card; the dashboard's `SyncCard` shows one line only when `state` is not `ok`. `/api/health` stays public and unchanged.

| Case (now = day 100) | State |
| --- | --- |
| backup 10 h ago, restore ok day 95, offsite off | ok, with the note "no copy leaves this server" |
| backup 27 h ago | overdue (limit 26 h) |
| last failure newer than last success | failed |
| restore-check failed day 99, ok day 65 | failed, "last worked day 65" |
| restore ok day 59 | overdue (41 > 40 days) |
| folder empty, `started` 2 h ago | waiting for the first backup |
| no restore check ever, `restore-check-since` day 59, `started` day 99 | overdue (41 > 40 days) |

Tests: `deployScripts.test.ts` with a fixed clock and stub scripts (due, not due, month change over New Year in UTC, retry after failure, orphan cleanup that leaves other databases alone); `deployConfig.test.ts` for the mount being read-only and limited to `status`. Update README line 131 and the header of `restore-check.sh`, which call this Phase 6 work.

## 5. Performance

### 5.1 What was measured

Generated ten years in PostgreSQL 16.16 on the shared 4-core machine: 63,260 transactions, 3,662 split lines, 12 accounts, 100 categories, 12,000 plan cells, 43,812 balance snapshots, 5,196 linked recurring charges. Median of 7 runs after 2 warm-ups. Other agents were working (load average 1.2 to 3.7), so treat the figures as ±30 %. The database was dropped.

| Call | Median, ms |
| --- | --- |
| `getPlan`, 6 months | 232 |
| of which `loadCategoryActuals`, 10 years | 114 to 135 |
| of which `computePlan` (pure) | 36 to 44 |
| `getPlan`, 24 months | 230 to 270 |
| `getDashboard` | 640 to 700 |
| of which `getPlan` | 233 |
| of which `projectForHousehold`, 30 days | 257 |
| of which `netWorth` | 66 to 74 |
| `listTransactions`: newest 50 / one cell / text search without a hit | 4 / 4 / 106 |
| Ingest of 5,000 CSV rows into that ledger | 5,743 |

EXPLAIN (ANALYZE), execution time in ms:

| Query | Now | With index |
| --- | --- | --- |
| Actuals, 10 years, all categories | 85 (sequential scan) | 84, not used |
| Category × payee × month, 24 months | 23 | 22 |
| Actuals with a tag filter | 2.2 | 1.8 |
| Latest balances, `distinct on` | 40 | lateral join instead: 0.06 |
| 120 month ends × 12 accounts, lateral | 6.5 | uses `balance_snapshot_date_idx` |
| Delete 2,000 transactions (undo) | 416, of which 369 in the `split` foreign key | 52 |
| Rows of one import (`import_log_id`) | 11.7 (sequential scan) | not measured |

### 5.2 Changes

1. **Migration.** `split_transaction_idx` on `split(transaction_id)`: the only index with a measured gain that matters (undo eight times faster; each deletion scans `split` today, so the cost grows with both). Also `split_category_idx` on `split(category_id)`, for the same foreign-key reason when a category is deleted, and `transaction_tag_tag_idx` on `transaction_tag(tag_id)` for tag deletion. Together 200 kB here. **Not** added: `transaction(import_log_id)`, 12 ms on a rare action; any covering index for actuals, since the query reads the whole table anyway.
2. **`latestBalances`:** replace `distinct on` by `account cross join lateral (… order by date desc limit 1)`. Expect most of `netWorth`'s 70 ms to go. Same results, tested against the old query on random data before it is removed.
3. **Dashboard:** read the plan once. `getDashboard` calls `getPlan` for this month, then `projectForHousehold` reaches `loadCashFlowInput`, which calls `getPlan` for this month to the horizon's month and already shares it with `spendingRemainingByMonth`. Load that range once in `getDashboard`, use its first summary for the card, and pass it down (`LoadCashFlowInputQuery` and `ProjectForHouseholdInput` gain an optional `plan`; it is not a request field). A test asserts that the first summary of the longer range equals the one-month plan's. The two calls make up about 490 of 660 ms.
4. **Leave `getPlan` alone.** It aggregates from the plan start because rollovers need the whole history. 230 ms at ten years is inside the budget. If it ever is not, the next step is to keep closed months' actuals in a table, which brings invalidation with every late edit. Do not build that now.

### 5.3 Budgets

| What | Budget at 10 years |
| --- | --- |
| `GET /api/plan`, 6 or 24 months | 400 ms |
| `GET /api/dashboard` | 500 ms |
| Any report, 12 months with comparisons / 120 months | 250 / 500 ms |
| One cell's drill-down | 50 ms |
| Import of 5,000 rows | 10 s |
| Plan grid, 100 categories × 24 months: first paint after data / longest task while scrolling | 500 / 50 ms |
| Plan grid, one cell edit to updated totals on screen | 600 ms |
| Simulation, 10,000 paths | as in `packages/retirement/bench/run.ts`: 5 µs per path-year on one thread, 2 s on three |

These are proposals, not spec figures; the spec names no numbers.

**How to measure.**

- `packages/db/bench/`: a seeded generator (`seedTenYears.ts`, no `random()` of the server, so runs repeat) and `run.ts`, which creates its own database, prints the table above and drops it. A `PERF=1` Vitest suite asserts the budgets with a factor of 2; the normal run skips it, because shared machines make timing tests lie. The normal run asserts instead that the plan of the undo query uses `split_transaction_idx` and that the dashboard calls `loadCategoryActuals` once.
- Grid: headless Chromium against the built app and the generated data, `PerformanceObserver` for long tasks, at 1280 and 390 px. `PlanGrid.tsx` virtualizes rows (overscan 8) but not columns: about 20 visible rows × 24 months is roughly 500 cells, each with an input. Measure first. Virtualize columns only if the scroll budget fails; it complicates the keyboard navigation and the sticky summary.
- **Simulations.** A run of the bench today gave 8.35 µs (parametric) and 6.72 µs (bootstrap) per path-year on one thread and 2.5 to 2.7 s on three threads, against 3.31 and 3.15 µs in the Phase 4 plan. The machine was loaded, so this is not evidence of a regression, nor is it evidence of none: **repeat it on an idle machine before Phase 6 starts and after Phase 5**, which adds work to every path-year. Tune only if the idle figure misses the budget.

## 6. Sweep of Phases 1 to 3

Searched the phase plans, the audit and the README for "deferred", "later", "Phase 6", "Polish", "not built", "left out", and the spec sentence by sentence for these phases.

| # | Item | Where | Proposal |
| --- | --- | --- | --- |
| S1 | OFX/QFX import | phase-3 plan, line 70 | **Build**, §2. |
| S2 | Monthly restore test; backup state in the app | phase-1 decisions 72, 78 | **Build**, §4. |
| S3 | Split line without a category | found here | **Build** (small). Deleting a category sets its split lines to null. Such a line is in no actual, and `loadUncategorized` skips transactions that have splits, so the money vanishes from the plan. Count at line level in all four copies of the predicate: `loadUncategorized` (`plan.ts`), `countUncategorized` and the `uncategorized` filter (`transactions.ts`), and `uncategorized` in `retirementBaseline.ts`, which seeds retirement spending and says it uses the plan's predicate. Best as one shared SQL function in `planScope.ts`. Case: −100 split 60 Groceries, 40 null gives Groceries 6000 and uncategorized 1 row, 4000. |
| S4 | Tag filter in the register | absent from `ListTransactionsQuery` | **Build**; the report drill-down needs it. |
| S5 | `transaction.bucket_override` | phase-2 decision 6, "kept for a later phase" | **Leave out**, keep the column and say so in the plan document. A bucket belongs to the category; an override per transaction would break "the cell equals its list". The spec lists it only in the data model: flag. |
| S6 | `return_of_capital`, `capital_gain_distribution`, `average` lot method | phase-3 question 3 | **Leave out** unless the owner's funds use them. Return of capital changes basis and tax; it needs its own design. OFX reports such rows and does not import them. |
| S7 | Undo for positions and trades files | none exists | **Build**, §2.8. |
| S8 | Cross-account list of investment transactions | phase-3 plan, line 91 | **Leave out.** The Trades tab per account covers it, and the Income and Realized pages cross accounts. |
| S9 | Synthesized 401(k) payroll contributions | phase-3 question 2 | **Leave out** of Phase 6. Phase 4 takes contributions as planner inputs. Invented trades would falsify lots. |
| S10 | Unrealized gain from a statement's cost basis, term unknown | phase-3 question 4 | **Leave out.** The holdings page already says when a basis is unknown; nobody has asked for the reported figure. |
| S11 | Concentration thresholds and rebalance band as settings | phase-3 question 5 | **Leave out**; the constants are together in `investmentViews.ts` (`CONCENTRATION_*_BP`). |
| S12 | Branded `Fixed8` type | phase-3 question 6 | **Leave out**; a wide refactor without a visible result. |
| S13 | Dividends, interest and fees as cash on the positions basis | phase-3 question 7 | **Leave out**; the next statement corrects it. |
| S14 | Price provider terms and fund coverage | phase-3 question 1 | **Owner**, before relying on it. |
| S15 | History from the current budgeting app | spec, open questions | **Leave out** as a feature: bank CSV import does it if the export has date, amount and description. Categories would be lost. Owner decides (question 4). |
| S16 | Dashboard retirement card | phase-2 plan, line 91 | Phase 4, not here. |
| S17 | More than one currency | not in the spec | **Leave out**; OFX refuses other currencies. |

## 7. Build order

`docs/phase-6-plan.md` turns these steps into lanes and binds where the two differ.

Steps 1 to 4 are independent of each other and can go to separate builders; only one of them generates a migration at a time.

1. **Base and indexes.** Migration (three indexes, `ofx` log kind if it is a database constraint), `ledgerFilterSql`, filters on the three loaders, S3, S4, `latestBalances`, the bench. Equality tests.
2. **OFX parser**, pure, with fixtures.
3. **Restore schedule and status**, scripts, route, card.
4. **PWA** icons, manifest, `no-store` hook, install card.
5. **Report functions** in shared (windows, Sankey, CSV writer), then services and routes. After 1.
6. **OFX service, routes, undo, page.** After 2.
7. **Report pages.** After 5.
8. **Dashboard sharing and grid measurements**; simulation bench on an idle machine.
9. **Gate.** The spec gives Phase 6 no gate. Proposed, `docs/phase-6-gate.md`: the equality rule on generated data; an OFX file imported after the same period by CSV adds nothing; undo returns the ledger and lots to their former state; a restore check run by the schedule and shown in the app; install criteria met in Chromium; budgets met on an idle machine.

Every page is checked in headless Chromium at desktop width and 390 px.

## 8. Outside sources

Refused by the network when tried once each: financialdataexchange.org (the OFX 2.2 specification), a bank's copy of OFX 2.0.2, xml.coverpages.org, owasp.org, web.dev. For those only search results were read. "Secondary" means two named sources agree.

| Fact | Source | Mark |
| --- | --- | --- |
| Element and field names of bank, card and investment statements; `BUYTYPE`, `INCOMETYPE`, `TFERACTION` values; FITID up to 255 characters | `ofxtools` 1.2.1 source (cites OFX sections 11 and 13); class reference of OFX 2.1.1 at schemas.liquid-technologies.com, class level only | unverified below class level: one source |
| FITID is unique within an account only | kmymoney-devel, 2013-02, 009846 (quotes the specification); gnucash-user, 2005-11, 015180 | secondary |
| Some banks change FITIDs between downloads | KMyMoney list 2019-03, 022980; GnuCash list | secondary |
| `CORRECTFITID` with REPLACE replaces the named row; `CORRECTACTION` is sent without it | KMyMoney bug 390681, list messages 2018-02 020182 and 2019-04 023040 | unverified: one project |
| Meaning of `CORRECTACTION` DELETE | none | unverified |
| 1.x header keys, charset names, header variants, unclosed leaves | `ofxparse` source; `ofxtools` header module | secondary |
| Date format with optional time and offset; many banks send local time | libofx `ofx_utilities.cpp`; GnuCash bug 636340 | secondary |
| A buy's `TOTAL` is negative and includes the commission | sample in the `ofxtools` tests | unverified: one source |
| Sign of `UNITS` in a sale; `AVGCOSTBASIS` per share or total; content of `AVAILCASH`; `CURRENCY` semantics | none | unverified; the design does not depend on them |
| Formula triggers `= + - @`, tab, CR; prefix and quoting; loss after saving again in Excel | OWASP "CSV Injection", through search; CWE-1236 | secondary |
| Install needs a name, 192 and 512 px icons, `start_url`, `display` | web.dev "Install criteria", through search; MDN "Making PWAs installable" | secondary |
| Maskable safe zone, central 80 % | web.dev "Learn PWA", through search, for the maskable icon; the 80 % figure was not confirmed | unverified |
| `apple-touch-icon` link and 180 × 180 px | Apple, "Configuring Web Applications", fetched 2026-12-24 | primary |

## 9. Open questions for the owner

1. **Savings rate:** is "kept ÷ take-home income" the figure you want, or only what went to savings goals? The design shows both and calls the first one the rate.
2. **Subscriptions:** should rent and insurance count in the subscription report, as they do on the Subscriptions page?
3. **OFX samples:** can you download one real file from each institution? Several signs and fields are unverified without one. Remove the account numbers before sharing it.
4. **History:** do you want to import from the current budgeting app, and with its categories?
5. **Restore test:** is a throwaway database acceptable in place of the spec's throwaway container?
6. **Fund distributions:** do your funds pay return of capital, or do you use average cost? This decides S6.
