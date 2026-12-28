import { addUp, deflateYearTable, PLANNER_DISCLAIMER, roundDivHalfAway, type PlanBucket, type SimSummary, type StrategyConfig, type StrategyEvent, type TaxedIncome, type YearRow, type YearTable, type YearTableAccount } from "@meridian/shared";
import { money } from "./format.js";
import { ageLabel, bpExact, BUCKETS, bucketLabel, csvMoney, percentText, priceLevelText, ratioBp } from "./retirementFormat.js";

/**
 * The year-by-year table and its drawer (strategies-outputs-web §5.5 items 6 and 7, seams C37,
 * C42, C52): the column groups, the rows' tones and event chips, the CSV export, and the drawer's
 * two lists. Every amount is a cents string from the stored `YearTable` (nominal) or from the
 * shared bigint `deflateYearTable` (today's dollars); nothing is computed in floats.
 */

export type YearGroupId = "year" | "income" | "spending" | "withdrawals" | "conversions" | "taxes" | "charges" | "contributions" | "ending" | "rates";

export interface YearTableColumn {
  id: string;
  group: YearGroupId;
  label: string;
  kind: "text" | "money" | "bp" | "level";
  /** Shown only when its group is expanded (the group's first column is its headline). */
  detail: boolean;
  /** The cell's raw value: cents for money, basis points for bp, the stored level, or text; `null` when the run did not model it. */
  value: (row: YearRow) => string | null;
}

/** What a cell says when the run did not compute the figure: never 0, which would be a claim (charges.md C11, §10.1). */
export const NOT_MODELLED_TEXT = "not modelled";

/** The run's own record of which charges it computed (`SimSummary.charges`); absent in a run stored before version 2. */
export type ChargesModelled = SimSummary["charges"];

/** The groups in display order, with the label of their expand control. */
export const YEAR_GROUPS: ReadonlyArray<{ id: YearGroupId; label: string }> = [
  { id: "year", label: "Year" },
  { id: "income", label: "Income" },
  { id: "spending", label: "Spending" },
  { id: "withdrawals", label: "Withdrawals" },
  { id: "conversions", label: "Conversions" },
  { id: "taxes", label: "Taxes" },
  { id: "charges", label: "State tax and charges" },
  { id: "contributions", label: "Contributions" },
  { id: "ending", label: "Ending balance" },
  { id: "rates", label: "Inflation and return" },
];

const PHASE_LABELS: Record<YearRow["phase"], string> = { accumulation: "Saving", transition: "Transition", retirement: "Retirement" };

const sumCents = (values: readonly string[]) => values.reduce((s, v) => s + BigInt(v), 0n).toString();

/** The people's names for column labels; "Person 1", "Person 2" when none is given. */
function personName(people: readonly string[] | undefined, i: number): string {
  return people?.[i] ?? `Person ${i + 1}`;
}

function bucketsOf(accounts: readonly YearTableAccount[]): PlanBucket[] {
  return BUCKETS.filter((b) => accounts.some((a) => a.bucket === b));
}

/**
 * The columns of a table (§5.5 item 6): year, ages and phase; income (total, then wages, Social
 * Security per person, pensions and annuities, rental, other); spending (funded, then planned, core,
 * healthcare, long-term care, goals, shortfall); withdrawals (total, then by account type, by
 * account, "of which RMD" and the rate); conversions; taxes (the federal total, then ordinary,
 * capital gains, net investment income tax, penalties, and payroll tax, which is not in the total,
 * C37); the charges beside federal tax (total, then IRMAA, the marketplace premium, its credit and
 * state tax, charges.md §10.1; `null` where the run did not model one); contributions (total, then employee and employer); ending balance (total, then by account
 * type and by account); the inflation index and the year's return. Buckets with no account are
 * left out. Account names come from the feed and are text, never markup.
 */
export function yearTableColumns(table: Pick<YearTable, "accounts" | "rows">, people?: readonly string[], modelled?: ChargesModelled): YearTableColumn[] {
  const persons = table.rows[0]?.ages.length ?? 0;
  const buckets = bucketsOf(table.accounts);
  const cols: YearTableColumn[] = [];
  const add = (group: YearGroupId, id: string, label: string, kind: YearTableColumn["kind"], detail: boolean, value: YearTableColumn["value"]) =>
    cols.push({ id, group, label, kind, detail, value });

  add("year", "year", "Year", "text", false, (r) => String(r.year));
  add("year", "ages", "Ages", "text", false, (r) => ageLabel(r.ages, r.alive));
  add("year", "phase", "Phase", "text", false, (r) => PHASE_LABELS[r.phase]);

  add("income", "income", "Income", "money", false, (r) => r.income.total);
  add("income", "wages", "Wages", "money", true, (r) => r.income.wages);
  for (let p = 0; p < persons; p++) add("income", `ss_${p}`, `Social Security (${personName(people, p)})`, "money", true, (r) => r.income.socialSecurity[p] ?? "0");
  add("income", "pension", "Pensions and annuities", "money", true, (r) => r.income.pensionAnnuity);
  add("income", "rental", "Rental", "money", true, (r) => r.income.rental);
  add("income", "other_income", "Other income", "money", true, (r) => r.income.other);

  add("spending", "funded", "Spending", "money", false, (r) => r.spending.funded);
  add("spending", "planned", "Planned", "money", true, (r) => r.spending.planned);
  add("spending", "core", "Core", "money", true, (r) => r.spending.core);
  add("spending", "healthcare", "Healthcare", "money", true, (r) => r.spending.healthcare);
  add("spending", "ltc", "Long-term care", "money", true, (r) => r.spending.longTermCare);
  add("spending", "goals", "Goals", "money", true, (r) => r.spending.goals);
  add("spending", "shortfall", "Shortfall", "money", true, (r) => r.spending.shortfall);

  add("withdrawals", "withdrawals", "Withdrawals", "money", false, (r) => r.withdrawals.total);
  for (const b of buckets) add("withdrawals", `wd_${b}`, `Withdrawals: ${bucketLabel(b)} accounts`, "money", true, (r) => r.withdrawals.byBucket[b]);
  table.accounts.forEach((a, i) => add("withdrawals", `wd_account_${i}`, `Withdrawals: ${a.name}`, "money", true, (r) => r.withdrawals.byAccount[i] ?? "0"));
  add("withdrawals", "rmd", "of which RMD", "money", true, (r) => r.withdrawals.rmdTotal);
  add("withdrawals", "rate", "Withdrawal rate", "bp", true, (r) => String(r.strategy.withdrawalRateBp));

  add("conversions", "conversions", "Roth conversions", "money", false, (r) => r.conversions);

  add("taxes", "tax", "Federal tax", "money", false, (r) => r.tax.totalFederalCents);
  add("taxes", "ordinary_tax", "Ordinary tax", "money", true, (r) => r.tax.ordinaryTaxCents);
  add("taxes", "gains_tax", "Capital gains tax", "money", true, (r) => r.tax.capitalGainsTaxCents);
  add("taxes", "niit", "Net investment income tax", "money", true, (r) => r.tax.niitCents);
  add("taxes", "penalties", "Penalties", "money", true, (r) => sumCents([r.tax.earlyPenaltyCents, r.tax.hsaPenaltyCents]));
  add("taxes", "payroll", "Payroll tax", "money", true, (r) => r.tax.payrollTaxCents);

  const known = chargesKnown(modelled);
  const charge = (on: boolean, value: (c: NonNullable<YearRow["charges"]>) => string | null) => (r: YearRow) => (on && r.charges !== undefined ? value(r.charges) : null);
  add("charges", "charges", "Charges total", "money", false, charge(known.any, (c) => c.total));
  add("charges", "irmaa", "IRMAA", "money", true, charge(known.irmaa, (c) => irmaaCents(c)));
  add("charges", "marketplace", "Marketplace premium", "money", true, charge(known.aca, (c) => c.marketplacePremium));
  add("charges", "premium_credit", "Premium tax credit", "money", true, charge(known.aca, (c) => c.premiumTaxCredit));
  add("charges", "state_tax", "State tax", "money", true, charge(known.state, (c) => (c.state === undefined ? null : c.stateTax)));

  add("contributions", "contributions", "Contributions", "money", false, (r) => sumCents([r.contributions.employee, r.contributions.employer]));
  add("contributions", "employee", "Employee", "money", true, (r) => r.contributions.employee);
  add("contributions", "employer", "Employer", "money", true, (r) => r.contributions.employer);

  add("ending", "ending", "Ending balance", "money", false, (r) => r.ending.total);
  for (const b of buckets) add("ending", `end_${b}`, `Ending: ${bucketLabel(b)} accounts`, "money", true, (r) => r.ending.byBucket[b]);
  table.accounts.forEach((a, i) => add("ending", `end_account_${i}`, `Ending: ${a.name}`, "money", true, (r) => r.ending.byAccount[i] ?? "0"));

  add("rates", "cpi", "Inflation index", "level", false, (r) => r.cpiEnd);
  add("rates", "return", "Return", "bp", false, (r) => String(r.portfolioReturnBp));
  return cols;
}

/** Which charges the run computed. Without the run's record only the row can say: a row without charges modelled none. */
function chargesKnown(modelled: ChargesModelled): { irmaa: boolean; aca: boolean; state: boolean; any: boolean } {
  if (modelled === undefined) return { irmaa: true, aca: true, state: true, any: true };
  const known = { irmaa: modelled.irmaa, aca: modelled.aca !== "off", state: modelled.stateTax.modelled };
  return { ...known, any: known.irmaa || known.aca || known.state };
}

/** The surcharges of everybody, Part B and Part D together. */
const irmaaCents = (c: NonNullable<YearRow["charges"]>) => sumCents([...c.irmaaPartB, ...c.irmaaPartD]);

/** The columns shown: every group's headline, and the detail of the expanded groups. */
export function visibleColumns(columns: readonly YearTableColumn[], expanded: ReadonlySet<YearGroupId> | "all"): YearTableColumn[] {
  return columns.filter((c) => !c.detail || expanded === "all" || expanded.has(c.group));
}

/** A cell as the page shows it: money as "$1,234.56", rates as "6.85%", the index trimmed. */
export function cellText(column: YearTableColumn, row: YearRow): string {
  const v = column.value(row);
  if (v === null) return NOT_MODELLED_TEXT;
  switch (column.kind) {
    case "money":
      return money(v);
    case "bp":
      return bpExact(Number(v));
    case "level":
      return priceLevelText(v);
    default:
      return v;
  }
}

/** An event chip's words (§5.5 item 6), with the strategy's own figures when it is given. */
export function eventLabel(event: StrategyEvent, strategy?: StrategyConfig): string {
  switch (event) {
    case "freeze":
      return "raise skipped";
    case "cut":
      return strategy?.kind === "guardrails" ? `cut ${percentText(strategy.cutBp)}` : "cut";
    case "raise":
      return strategy?.kind === "guardrails" ? `raise ${percentText(strategy.raiseBp)}` : "raise";
    case "band_floor":
      return "at the floor";
    case "band_ceiling":
      return "at the ceiling";
    case "cap":
      return strategy?.kind === "vpw" ? `capped at ${percentText(strategy.maxRateBp)}` : "capped";
    case "essentials":
      return "held at essentials";
    case "topped_up":
      return "topped up to essentials";
    case "rmd_excess":
      return "RMD above the rule";
  }
}

/** A drawdown row whose funded spending is more than a cent short of planned spending plus goals (the shared `pathStory` test), or that failed. */
export function isBelowPlan(row: YearRow): boolean {
  if (row.phase === "accumulation") return false;
  const sp = row.spending;
  return BigInt(sp.shortfall) > 0n || BigInt(sp.funded) + 1n < BigInt(sp.planned) + BigInt(sp.goals);
}

export interface YearRowView {
  year: number;
  cells: string[];
  /** `bad`: the first shortfall year; `bad_tint`: a later one; `warn`: below plan. */
  tone?: "bad" | "bad_tint" | "warn";
  /** "money ran out" on the first shortfall year. */
  flag?: string;
  events: string[];
}

export interface YearTableView {
  columns: YearTableColumn[];
  rows: YearRowView[];
  unit: "today" | "nominal";
  firstShortfallYear?: number;
}

export interface YearTableRequest {
  dollars: "today" | "nominal";
  expanded: ReadonlySet<YearGroupId> | "all";
  people?: readonly string[];
  strategy?: StrategyConfig;
  modelled?: ChargesModelled;
}

/**
 * The table as the page shows it (§5.5 item 6): the stored table in nominal dollars or deflated
 * through the shared bigint `deflateYearTable`; the first shortfall year marked "money ran out" in
 * the bad tone and later ones tinted; below-plan years in the warning tone; events as chips.
 */
export function yearTableView(table: YearTable, request: YearTableRequest): YearTableView {
  const shown = request.dollars === "today" ? deflateYearTable(table) : table;
  const columns = visibleColumns(yearTableColumns(shown, request.people, request.modelled), request.expanded);
  let firstShortfallYear: number | undefined;
  const rows = shown.rows.map((row): YearRowView => {
    const view: YearRowView = { year: row.year, cells: columns.map((c) => cellText(c, row)), events: row.strategy.events.map((e) => eventLabel(e, request.strategy)) };
    if (row.failed) {
      if (firstShortfallYear === undefined) {
        firstShortfallYear = row.year;
        view.tone = "bad";
        view.flag = "money ran out";
      } else view.tone = "bad_tint";
    } else if (isBelowPlan(row)) view.tone = "warn";
    return view;
  });
  const out: YearTableView = { columns, rows, unit: request.dollars };
  if (firstShortfallYear !== undefined) out.firstShortfallYear = firstShortfallYear;
  return out;
}

// ---- CSV (§5.5 item 6, "Export CSV") ----

/** One CSV field (RFC 4180); a text field that a spreadsheet would read as a formula is prefixed with an apostrophe. */
function csvField(text: string, isText: boolean): string {
  const safe = isText && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * The expanded table as CSV in the unit shown (§5.5 item 6, UI-4): a header of every group's
 * columns, one line per year, then the unit and the disclaimer as the last line. Money is a plain
 * decimal ("1234.56"), rates are percentages with two decimals, the inflation index the stored
 * level. A charge the run did not model says so instead of 0. Account and people names are quoted when needed and never start a formula. Lines end
 * with CRLF.
 */
export function yearTableCsv(table: YearTable, options: Omit<YearTableRequest, "expanded">): string {
  const shown = options.dollars === "today" ? deflateYearTable(table) : table;
  const columns = yearTableColumns(shown, options.people, options.modelled);
  const header = [...columns.map((c) => csvField(c.label, true)), "Events"].join(",");
  const lines = [header];
  for (const row of shown.rows) {
    const cells = columns.map((c) => {
      const v = c.value(row);
      if (v === null) return NOT_MODELLED_TEXT;
      if (c.kind === "money") return csvMoney(v);
      if (c.kind === "bp") return bpExact(Number(v));
      return csvField(v, c.kind === "text");
    });
    cells.push(csvField(row.strategy.events.map((e) => eventLabel(e, options.strategy)).join("; "), true));
    lines.push(cells.join(","));
  }
  lines.push(csvField(options.dollars === "today" ? "Amounts in today's dollars (the price level at the plan start)." : "Amounts in nominal dollars.", true));
  lines.push(csvField(PLANNER_DISCLAIMER, true));
  return `${lines.join("\r\n")}\r\n`;
}

// ---- The year drawer (§5.5 item 7, seams C37, C52) ----

export interface DrawerLine {
  label: string;
  cents: string;
  /** A note under the line: "of which RMD $3,175.65", "85% taxable". */
  detail?: string;
  /** A sub-line of the line above it. */
  indent?: boolean;
}

export interface CashLists {
  /** Income lines and withdrawals by account (RMD marked). */
  sources: DrawerLine[];
  /** Taxes, charges, payroll tax, contributions, spending and surplus saved. */
  uses: DrawerLine[];
  sourcesTotal: string;
  usesTotal: string;
  /** The two lists add up to the same total: every drawdown row (a few cents of rounding absorbed). */
  balanced: boolean;
  /** A difference beyond rounding, shown as the line "Not accounted for"; absent when there is none. */
  unexplainedCents?: string;
  /** "Spending is not modelled before retirement" in an accumulation row (C52). */
  note?: string;
}

export interface TaxLists {
  /** What entered adjusted gross income; adds up to `incomeTotal`. */
  income: DrawerLine[];
  incomeTotal: string;
  /** AGI, deductions and taxable income with its parts. */
  computation: DrawerLine[];
  /** The tax by component, adding up to the federal total. */
  taxes: DrawerLine[];
  totalCents: string;
  /** Federal tax ÷ AGI, truncated; absent when AGI is not above 0. */
  effectiveRateBp?: number;
  /** The year's top ordinary bracket (the engine's rate). */
  bracketRateBp: number;
  /** Payroll tax, a separate line (C37). */
  payroll: DrawerLine;
  /** What of state tax, IRMAA and marketplace help the run did not model; absent when it modelled all. */
  footnote?: string;
}

/** A figure of the drawer that is not an amount to add up: "Percent of the poverty line: 250%". */
export interface DrawerFact {
  label: string;
  value: string;
  detail?: string;
}

/** The year's charges beside federal tax (charges.md §10.1). */
export interface ChargeLists {
  /** Adds up to `totalCents`; the premium tax credit is negative. */
  lines: DrawerLine[];
  totalCents: string;
  irmaa: DrawerFact[];
  marketplace: DrawerFact[];
  /** The state's own computation, from its base to its taxable income. */
  state?: { code: string; lines: DrawerLine[] };
}

export interface YearDrawer {
  year: number;
  cash: CashLists;
  tax: TaxLists;
  /** Absent when the run modelled none of them. */
  charges?: ChargeLists;
}

/** Rounding cells once each leaves at most a few cents between the two sides of the cash identity (the engine's own test allows 5). */
export const DRAWER_ROUNDING_CENTS = 5n;

const nonZero = (lines: DrawerLine[]) => lines.filter((l) => BigInt(l.cents) !== 0n);

/**
 * One person's benefit parts in words (seams C37): "includes $450.00 spousal and $1,200.00
 * survivor; $3,000.00 withheld by the earnings test". Undefined when every part is 0.
 */
export function socialSecurityPartsText(parts: YearRow["income"]["socialSecurityParts"][number] | undefined): string | undefined {
  if (parts === undefined) return undefined;
  const includes: string[] = [];
  if (BigInt(parts.spousal) !== 0n) includes.push(`${money(parts.spousal)} spousal`);
  if (BigInt(parts.survivor) !== 0n) includes.push(`${money(parts.survivor)} survivor`);
  const out: string[] = [];
  if (includes.length > 0) out.push(`includes ${includes.join(" and ")}`);
  if (BigInt(parts.withheld) !== 0n) out.push(`${money(parts.withheld)} withheld by the earnings test`);
  return out.length === 0 ? undefined : out.join("; ");
}

/**
 * "What you were taxed on": what entered adjusted gross income, adding up to it (review RP-1). The
 * figures are the engine's own parts (`YearRow.taxedIncome`): wages after pre-tax contributions, the
 * taxable part of a pension or annuity, gains net of earlier losses, last year's bill and cash
 * interest. A run stored before the engine recorded them lists the year's amounts instead, with
 * what they leave unexplained on its own line.
 */
function taxedIncomeLines(row: YearRow): { lines: DrawerLine[]; total: string } {
  const agi = row.tax.agiCents;
  const inc = row.income;
  const inv = row.investment;
  const parts: TaxedIncome = row.taxedIncome ?? {
    wages: inc.wages,
    pension: inc.pensionAnnuity,
    preTax: row.withdrawals.byBucket.pre_tax,
    conversions: row.conversions,
    roth: "0",
    hsa: "0",
    interest: inv.coupons,
    dividends: inv.dividends,
    gains: inv.realizedGains,
    rental: inc.rental,
    other: inc.other,
    socialSecurity: row.tax.taxableSocialSecurityCents,
  };
  const lines: DrawerLine[] = [];
  const add = (label: string, cents: string, detail?: string, keep = false) => {
    if (!keep && BigInt(cents) === 0n) return;
    lines.push(detail === undefined ? { label, cents } : { label, cents, detail });
  };
  // Each part is rounded on its own, so a difference of a few cents is not a difference.
  const beyondRounding = (a: bigint) => a > DRAWER_ROUNDING_CENTS || a < -DRAWER_ROUNDING_CENTS;
  const deferred = BigInt(inc.wages) - BigInt(parts.wages);
  add("Wages", parts.wages, beyondRounding(deferred) ? `after ${money(deferred.toString())} of pre-tax contributions` : undefined);
  const received = (whole: string, taxed: string) => (beyondRounding(BigInt(whole) - BigInt(taxed)) ? `of ${money(whole)} received` : undefined);
  add("Pensions and annuities", parts.pension, received(inc.pensionAnnuity, parts.pension));
  add("Pre-tax withdrawals", parts.preTax, BigInt(row.withdrawals.rmdTotal) > 0n ? `of which RMD ${money(row.withdrawals.rmdTotal)}` : undefined);
  add("Roth conversions", parts.conversions);
  add("Roth earnings withdrawn early", parts.roth);
  add("HSA withdrawals not for medical costs", parts.hsa);
  add("Interest", parts.interest);
  add("Dividends", parts.dividends);
  if (BigInt(parts.gains) < 0n) add("Capital loss used", parts.gains);
  else add("Realized gains", parts.gains, beyondRounding(BigInt(inv.realizedGains) - BigInt(parts.gains)) ? "after losses carried from earlier years" : undefined);
  add("Rental", parts.rental);
  add("Other income", parts.other, received(inc.other, parts.other));
  const benefits = BigInt(sumCents(inc.socialSecurity));
  const taxableBp = ratioBp(parts.socialSecurity, benefits);
  // Benefits that are not taxed at all still get their line: that is worth knowing.
  add("Taxable Social Security", parts.socialSecurity, taxableBp === undefined ? undefined : `${percentText(taxableBp)} of ${money(benefits.toString())} received`, benefits !== 0n);
  const rest = BigInt(agi) - lines.reduce((s, l) => s + BigInt(l.cents), 0n);
  add("Not itemized (run the plan again for the detail)", rest.toString());
  return { lines, total: agi };
}

/** "State tax", "State tax and IRMAA", "State tax, IRMAA and marketplace premium help". */
function listText(items: readonly string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]!}`;
}

/** What the run left out of the charges, for the note under the tax. */
function chargesFootnote(row: YearRow, known: ReturnType<typeof chargesKnown>): string | undefined {
  const c = row.charges;
  const out: string[] = [];
  if (c === undefined || !known.state || c.state === undefined) out.push("state tax");
  if (c === undefined || !known.irmaa) out.push("IRMAA");
  if (c === undefined || !known.aca) out.push("marketplace premium help");
  if (out.length === 0) return undefined;
  const text = listText(out);
  return `${text[0]!.toUpperCase()}${text.slice(1)} ${out.length === 1 ? "is" : "are"} not modelled in this run.`;
}

function chargeLists(row: YearRow, known: ReturnType<typeof chargesKnown>, dollars: "today" | "nominal"): ChargeLists | undefined {
  const c = row.charges;
  if (c === undefined || !known.any) return undefined;
  const lines: DrawerLine[] = [];
  const irmaa: DrawerFact[] = [];
  const marketplace: DrawerFact[] = [];
  if (known.irmaa) {
    lines.push({ label: "IRMAA, Part B", cents: sumCents(c.irmaaPartB) }, { label: "IRMAA, Part D", cents: sumCents(c.irmaaPartD) });
    irmaa.push({ label: "IRMAA tier", value: c.irmaaTier === 0 ? "none" : `${c.irmaaTier} of 5` });
    irmaa.push(
      c.irmaaMagi === undefined
        ? { label: `Income of ${row.year - 2} that sets it`, value: "not known" }
        : { label: `Income of ${row.year - 2} that sets it`, value: money(c.irmaaMagi), ...(dollars === "today" ? { detail: `at ${row.year}'s price level` } : {}) },
    );
  }
  if (known.aca) {
    lines.push({ label: "Marketplace premium", cents: c.marketplacePremium }, { label: "Premium tax credit", cents: (-BigInt(c.premiumTaxCredit)).toString() });
    if (c.aca !== undefined) {
      marketplace.push({ label: "Months with marketplace cover", value: String(c.aca.months) });
      marketplace.push({ label: "Income as a share of the poverty line", value: percentText(c.aca.povertyRatioBp) });
      if (c.aca.applicableBp !== undefined) marketplace.push({ label: "Share of income paid before the credit", value: bpExact(c.aca.applicableBp) });
      if (c.aca.magiLimit !== undefined) {
        marketplace.push({ label: "The credit ends above an income of", value: money(c.aca.magiLimit) });
        // The limit is a full year's income, so a part year is compared at its yearly rate.
        const partYear = row.yearFractionPpm < 1_000_000;
        const income = partYear ? roundDivHalfAway(BigInt(row.tax.magiAcaCents) * 1_000_000n, BigInt(row.yearFractionPpm)) : BigInt(row.tax.magiAcaCents);
        const room = BigInt(c.aca.magiLimit) - income;
        marketplace.push({ label: room < 0n ? "Income above the limit" : "Room below the limit", value: money((room < 0n ? -room : room).toString()), ...(partYear ? { detail: "at a full year's income" } : {}) });
      }
    }
  }
  const out: ChargeLists = { lines, totalCents: c.total, irmaa, marketplace };
  if (known.state && c.state !== undefined) {
    const st = c.state;
    lines.push({ label: `State tax (${st.code})`, cents: c.stateTax });
    const minus = (cents: string) => (-BigInt(cents)).toString();
    out.state = {
      code: st.code,
      lines: [
        { label: "Federal taxable income", cents: st.base },
        ...nonZero([
          { label: "Added back", cents: st.additions },
          { label: "Social Security subtracted", cents: minus(st.socialSecuritySubtraction) },
          { label: "Retirement income subtracted", cents: minus(st.retirementSubtraction) },
        ]),
        { label: "State taxable income", cents: st.taxable },
      ],
    };
  }
  out.lines = nonZero(lines);
  return out;
}

/**
 * The year's charges as uses of cash. The months before spending started store one total, so a first
 * drawdown year with charges in them shows one line for the rest.
 */
function chargeUses(row: YearRow): DrawerLine[] {
  const c = row.charges;
  if (c === undefined) return [];
  const before = BigInt(row.preStart?.charges ?? "0");
  if (before !== 0n) return [{ label: "State tax and charges (on the months after spending started)", cents: (BigInt(c.total) - before).toString() }];
  return [
    { label: "State tax", cents: c.stateTax },
    { label: "IRMAA (Medicare surcharges)", cents: irmaaCents(c) },
    { label: "Marketplace premium less its tax credit", cents: (BigInt(c.marketplacePremium) - BigInt(c.premiumTaxCredit)).toString() },
  ];
}

/**
 * The drawer of one row, in the row's unit (pass a row of `deflateYearTable` for today's
 * dollars). "Where the money came from and went": income + withdrawals = federal tax (less the tax
 * on income before spending started) + the charges (less those of the same months) + payroll tax + employee contributions + spending + surplus
 * saved + take-home pay before spending started (`YearRow.preStart`). In a drawdown row the two
 * sides are the same total but for each cell's own rounding; that difference (at most
 * `DRAWER_ROUNDING_CENTS`) is absorbed by the largest use (`addUp`), and a larger one is shown as
 * its own line. An accumulation row lists both sides with the note instead (C52). "What you were
 * taxed on" lists the parts of AGI, then AGI, deductions and taxable income, then the tax by component.
 */
export function yearDrawer(row: YearRow, accounts: readonly YearTableAccount[], people?: readonly string[], options: { modelled?: ChargesModelled; dollars?: "today" | "nominal" } = {}): YearDrawer {
  const inc = row.income;
  const sources: DrawerLine[] = nonZero([{ label: "Wages", cents: inc.wages }]);
  inc.socialSecurity.forEach((cents, p) => {
    const line: DrawerLine = { label: `Social Security (${personName(people, p)})`, cents };
    const detail = socialSecurityPartsText(inc.socialSecurityParts[p]);
    if (detail !== undefined) line.detail = detail;
    // A benefit the earnings test withheld whole still gets its line, so the owner sees why it is 0 (C37).
    if (BigInt(cents) !== 0n || detail !== undefined) sources.push(line);
  });
  sources.push(
    ...nonZero([
      { label: "Pensions and annuities", cents: inc.pensionAnnuity },
      { label: "Rental", cents: inc.rental },
      { label: "Other income", cents: inc.other },
    ]),
  );
  accounts.forEach((a, i) => {
    const cents = row.withdrawals.byAccount[i] ?? "0";
    if (BigInt(cents) === 0n) return;
    const rmd = row.withdrawals.rmdByAccount[i] ?? "0";
    const line: DrawerLine = { label: `Withdrawn from ${a.name}`, cents };
    if (BigInt(rmd) > 0n) line.detail = `of which RMD ${money(rmd)}`;
    sources.push(line);
  });
  const sourcesTotal = BigInt(inc.total) + BigInt(row.withdrawals.total);

  const pre = row.preStart;
  const tax = BigInt(row.tax.totalFederalCents) - BigInt(pre?.tax ?? "0");
  const useLines: DrawerLine[] = [
    { label: pre === undefined ? "Federal tax" : "Federal tax (on the months after spending started)", cents: tax.toString() },
    ...chargeUses(row),
    { label: "Payroll tax", cents: row.tax.payrollTaxCents },
    { label: "Employee contributions", cents: row.contributions.employee },
    { label: row.phase === "accumulation" ? "Goals" : "Spending", cents: row.spending.funded },
    { label: "Saved (surplus)", cents: row.surplusSaved },
  ];
  if (pre !== undefined) useLines.push({ label: "Take-home pay before spending started", cents: pre.takeHome });
  let uses = useLines;
  let usesSum = uses.reduce((s, l) => s + BigInt(l.cents), 0n);
  let balanced = false;
  const cash: Partial<CashLists> = {};
  if (row.phase === "accumulation") {
    cash.note = "Spending is not modelled before retirement: income less tax and contributions is not tracked.";
  } else {
    const residual = sourcesTotal - usesSum;
    if (residual !== 0n && residual <= DRAWER_ROUNDING_CENTS && residual >= -DRAWER_ROUNDING_CENTS) {
      const adjusted = addUp(sourcesTotal, uses.map((l) => BigInt(l.cents)));
      uses = uses.map((l, i) => ({ ...l, cents: adjusted[i]!.toString() }));
    } else if (residual !== 0n) {
      // Never hidden: a difference beyond rounding is its own line, so both lists still add up.
      uses = [...uses, { label: "Not accounted for", cents: residual.toString() }];
      cash.unexplainedCents = residual.toString();
    }
    usesSum = sourcesTotal;
    balanced = true;
  }
  uses = uses.filter((l) => BigInt(l.cents) !== 0n);

  const tx = row.tax;
  const { lines: income, total: incomeTotal } = taxedIncomeLines(row);

  const computation: DrawerLine[] = [
    { label: "Adjusted gross income", cents: tx.agiCents },
    { label: "Standard deduction", cents: tx.standardDeductionCents },
  ];
  if (BigInt(tx.seniorDeductionCents) !== 0n) computation.push({ label: "Senior deduction", cents: tx.seniorDeductionCents });
  computation.push({ label: "Taxable income", cents: tx.taxableIncomeCents });
  for (const line of [
    { label: "taxed as ordinary income", cents: tx.ordinaryTaxableCents },
    { label: "gains and qualified dividends at 0%", cents: tx.gainsAt0Cents },
    { label: "at 15%", cents: tx.gainsAt15Cents },
    { label: "at 20%", cents: tx.gainsAt20Cents },
  ]) {
    if (BigInt(line.cents) !== 0n) computation.push({ ...line, indent: true });
  }
  if (BigInt(tx.capitalLossCarryoverCents) !== 0n) computation.push({ label: "Capital loss carried to next year", cents: tx.capitalLossCarryoverCents });

  const taxes: DrawerLine[] = [
    { label: "Ordinary income tax", cents: tx.ordinaryTaxCents },
    { label: "Capital gains tax", cents: tx.capitalGainsTaxCents },
    { label: "Net investment income tax", cents: tx.niitCents },
    { label: "10% additional tax (early withdrawals)", cents: tx.earlyPenaltyCents },
    { label: "20% additional tax (HSA, not for medical costs)", cents: tx.hsaPenaltyCents },
  ];
  const taxLists: TaxLists = {
    incomeTotal,
    income,
    computation,
    taxes,
    totalCents: tx.totalFederalCents,
    bracketRateBp: tx.bracketRateBp,
    payroll: { label: "Payroll tax (Social Security and Medicare on wages; not in the total)", cents: tx.payrollTaxCents },
  };
  const known = chargesKnown(options.modelled);
  const footnote = chargesFootnote(row, known);
  if (footnote !== undefined) taxLists.footnote = footnote;
  const charges = chargeLists(row, known, options.dollars ?? "nominal");
  if (BigInt(tx.agiCents) > 0n) taxLists.effectiveRateBp = ratioBp(tx.totalFederalCents, tx.agiCents)!;

  return {
    year: row.year,
    cash: { sources, uses, sourcesTotal: sourcesTotal.toString(), usesTotal: usesSum.toString(), balanced, ...cash },
    tax: taxLists,
    ...(charges === undefined ? {} : { charges }),
  };
}
